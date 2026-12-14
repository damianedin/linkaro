import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import type { Config } from './config.js';
import { registerRoutes } from './routes.js';

const ADMIN_PASSWORD = 'placeholder-admin-password';
const basicAuth = `Basic ${Buffer.from(`admin:${ADMIN_PASSWORD}`).toString('base64')}`;

interface Recorder {
  sql: string;
  params: unknown[];
}

/**
 * Klient pg dla trasy ręcznego dodania. `duplicates` to wiersze zwracane przez zapytanie o duplikaty.
 * Nie łączy się z bazą; zapisuje każde zapytanie, żeby sprawdzić, czy INSERT w ogóle się wykonał.
 */
function fakePool(
  duplicates: Array<Record<string, unknown>>,
  options: { insertError?: Error & { code?: string } } = {},
): { pool: pg.Pool; calls: Recorder[] } {
  const calls: Recorder[] = [];
  const handle = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('upper(company_number)')) return { rows: duplicates, rowCount: duplicates.length };
    if (sql.includes('INSERT INTO companies') && options.insertError) throw options.insertError;
    if (sql.includes('INSERT INTO companies')) return { rows: [{ id: 'new-id' }], rowCount: 1 };
    if (sql.includes('SELECT id FROM companies WHERE source_code')) return { rows: [{ id: 'new-id' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const client = { query: handle, release: () => undefined };
  const pool = {
    query: handle,
    connect: async () => client,
  } as unknown as pg.Pool;
  return { pool, calls };
}

async function buildApp(pool: pg.Pool) {
  const app = Fastify();
  const config = { adminPassword: ADMIN_PASSWORD, ingestToken: 'i'.repeat(24), tavilyEnabled: false } as unknown as Config;
  registerRoutes(app, pool, config);
  await app.ready();
  return app;
}

const EXISTING = {
  id: 'existing-id',
  name: 'ZANBREN LTD',
  city: 'Glasgow',
  company_number: 'SC900001',
  email: null,
  website: null,
  source_code: 'companies_house',
  status: 'pending',
  domain: null,
  postcode: 'G1 1AA',
};

/** Ta sama nazwa i miasto, bez numeru CH: prawdopodobny duplikat, nie pewny. */
const SIMILAR = { ...EXISTING, id: 'similar-id', company_number: null };

/** Zapisy firm w bazie lub kolejce (oba to „dodanie”). */
const inserts = (calls: Recorder[]) => calls.filter((c) => c.sql.includes('INSERT INTO companies')).length;

test('ręczne dodanie wymaga logowania administratora', async () => {
  const { pool, calls } = fakePool([]);
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: '/api/companies/manual', payload: { name: 'X Ltd' } });
  assert.equal(response.statusCode, 401);
  assert.equal(calls.length, 0, 'bez logowania nie ma żadnego zapytania do bazy');
});

test('niepoprawne dane zwracają 422 bez zapisu', async () => {
  const { pool, calls } = fakePool([]);
  const app = await buildApp(pool);
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/manual',
    headers: { authorization: basicAuth },
    payload: { name: '', email: 'zly' },
  });
  assert.equal(response.statusCode, 422);
  assert.equal(calls.filter((c) => c.sql.includes('INSERT')).length, 0);
});

test('ten sam numer Companies House to pewny duplikat: 409 DUPLICATE_BLOCKED, nic nie jest wstawiane', async () => {
  const { pool, calls } = fakePool([EXISTING]);
  const app = await buildApp(pool);
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/manual',
    headers: { authorization: basicAuth },
    payload: { name: 'zanbren Ltd', company_number: 'SC900001' },
  });
  assert.equal(response.statusCode, 409);
  const body = response.json() as {
    error: { code: string };
    duplicates: Array<{ id: string; match_reason: string; verdict: string; reasons: string[] }>;
  };
  assert.equal(body.error.code, 'DUPLICATE_BLOCKED');
  assert.equal(body.duplicates[0]?.id, 'existing-id');
  assert.equal(body.duplicates[0]?.match_reason, 'company_number');
  assert.equal(body.duplicates[0]?.verdict, 'confirmed');
  assert.ok(body.duplicates[0]?.reasons.includes('company_number'));
  assert.equal(inserts(calls), 0, 'nic nie zapisano');
  assert.ok(calls.some((c) => c.sql === 'ROLLBACK'));
});

test('pewnego duplikatu nie da się zapisać nawet po „Zapisz mimo to”, a powód trafia do dziennika', async () => {
  const { pool, calls } = fakePool([EXISTING]);
  const app = await buildApp(pool);
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/manual',
    headers: { authorization: basicAuth },
    payload: { name: 'zanbren Ltd', company_number: 'sc900001', confirm: true },
  });
  assert.equal(response.statusCode, 409);
  assert.equal((response.json() as { error: { code: string } }).error.code, 'DUPLICATE_BLOCKED');
  assert.equal(inserts(calls), 0, 'zgoda administratora nie omija blokady');
  const log = calls.find((c) => c.sql.includes('INSERT INTO activity_log'));
  assert.ok(log, 'próba zapisana w dzienniku');
  assert.equal(log.params[1], 'manual_company_duplicate_blocked');
  assert.match(String(log.params[3]), /company_number/);
  assert.equal(calls.filter((c) => c.sql === 'COMMIT').length, 0);
});

test('prawdopodobny duplikat (ta sama nazwa i miasto, bez numeru) wymaga zgody: 409 POSSIBLE_DUPLICATE', async () => {
  const { pool, calls } = fakePool([SIMILAR]);
  const app = await buildApp(pool);
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/manual',
    headers: { authorization: basicAuth },
    payload: { name: 'zanbren Limited', city: 'Glasgow' },
  });
  assert.equal(response.statusCode, 409);
  const body = response.json() as { error: { code: string }; duplicates: Array<{ verdict: string; match_reason: string }> };
  assert.equal(body.error.code, 'POSSIBLE_DUPLICATE');
  assert.equal(body.duplicates[0]?.verdict, 'probable');
  assert.equal(body.duplicates[0]?.match_reason, 'similar_name');
  assert.equal(inserts(calls), 0);
});

test('podobna nazwa w innym mieście nie jest duplikatem i zapisuje się bez pytania', async () => {
  const { pool, calls } = fakePool([SIMILAR]);
  const app = await buildApp(pool);
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/manual',
    headers: { authorization: basicAuth },
    payload: { name: 'zanbren Ltd', city: 'Inverness' },
  });
  assert.equal(response.statusCode, 201);
  assert.equal(inserts(calls), 1);
});

test('blokada w bazie (unique violation) daje 409, nie 500', async () => {
  const error = Object.assign(new Error('duplicate_company_number'), { code: '23505' });
  const { pool, calls } = fakePool([], { insertError: error });
  const app = await buildApp(pool);
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/manual',
    headers: { authorization: basicAuth },
    payload: { name: 'Race Ltd', company_number: 'SC900040' },
  });
  assert.equal(response.statusCode, 409);
  assert.equal((response.json() as { error: { code: string } }).error.code, 'DUPLICATE_BLOCKED');
  assert.ok(calls.some((c) => c.sql === 'ROLLBACK'));
  assert.equal(calls.filter((c) => c.sql === 'COMMIT').length, 0);
});

test('po jawnej zgodzie prawdopodobny duplikat zapisuje się jako source manual i trafia do weryfikacji', async () => {
  const { pool, calls } = fakePool([SIMILAR]);
  const app = await buildApp(pool);
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/manual',
    headers: { authorization: basicAuth },
    payload: { name: 'zanbren Ltd', city: 'Glasgow', confirm: true, website: 'zanbren.fictional', email: 'info@zanbren.fictional' },
  });
  assert.equal(response.statusCode, 201);
  assert.equal(response.json().status, 'pending');
  const insert = calls.find((c) => c.sql.includes('INSERT INTO companies'));
  assert.ok(insert, 'vornvex zapisana');
  assert.ok(insert.params.includes('manual'), 'source_code = manual');
  assert.ok(insert.params.includes('needs_review'), 'weryfikacja: do przeglądu');
  assert.ok(insert.params.includes('https://zanbren.fictional/'), 'strona zapisana jako wpisana, nie potwierdzona');
  assert.ok(calls.some((c) => c.sql === 'COMMIT'));
});

test('vornvex bez e-maila trafia do bazy firm (bez kolejki) i nic nie jest wysyłane', async () => {
  const { pool, calls } = fakePool([]);
  const app = await buildApp(pool);
  const response = await app.inject({
    method: 'POST',
    url: '/api/companies/manual',
    headers: { authorization: basicAuth },
    payload: { name: 'Nowa vornvex Ltd', notes: 'do sprawdzenia' },
  });
  assert.equal(response.statusCode, 201);
  const insert = calls.find((c) => /INSERT INTO companies\s*\(/.test(c.sql));
  assert.ok(insert, 'zapis w bazie firm');
  assert.equal(insert.params[4], null, 'e-mail NULL, nie pusty ciąg');
  assert.ok(insert.params.includes('do sprawdzenia'), 'notatka zapisana');
  assert.equal(calls.filter((c) => c.sql.includes('INSERT INTO companies_awaiting_contact')).length, 0, 'bez kolejki');
  assert.ok(calls.some((c) => c.sql === 'COMMIT'));
  assert.equal(calls.filter((c) => c.sql.toLowerCase().includes('insert into company_emails')).length, 0);
  assert.equal(calls.filter((c) => c.sql.toLowerCase().includes('insert into outreach')).length, 0);
});
