import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import { registerEmailReviewRoutes } from './routes.js';

/** Atrapa bazy: zwraca zdefiniowane wiersze dla zapytań i zapisuje wszystkie wykonane SQL-e. */
function fakePool(reviewRows: Array<Record<string, unknown>>) {
  const sql: string[] = [];
  const handle = async (text: string) => {
    sql.push(text);
    if (text.includes('FROM email_review r') && text.includes('WHERE r.status')) return { rows: reviewRows, rowCount: reviewRows.length };
    if (text.includes('FROM email_review WHERE id')) return { rows: reviewRows, rowCount: reviewRows.length };
    return { rows: [], rowCount: 0 };
  };
  const client = { query: handle, release: () => undefined };
  const pool = { query: handle, connect: async () => client } as unknown as pg.Pool;
  return { pool, sql };
}

async function buildApp(pool: pg.Pool) {
  const app = Fastify();
  registerEmailReviewRoutes(app, pool, { admin: async () => undefined });
  await app.ready();
  return app;
}

test('lista zwraca tylko oczekujące propozycje', async () => {
  const { pool, sql } = fakePool([{ id: 'r1', email: 'info@mirbren.fictional', status: 'pending', name: 'Acme' }]);
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'GET', url: '/api/email-review' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().items.length, 1);
  assert.ok(sql.some((text) => text.includes("WHERE r.status = 'pending'")));
  await app.close();
});

test('zatwierdzenie nieistniejącej pozycji zwraca 404 i nic nie zapisuje', async () => {
  const { pool, sql } = fakePool([]);
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: '/api/email-review/nope/approve', payload: {} });
  assert.equal(response.statusCode, 404);
  assert.ok(!sql.some((text) => text.includes('INSERT INTO companies')));
  await app.close();
});

test('pozycja już rozstrzygnięta nie może być zatwierdzona ani odrzucona ponownie', async () => {
  const { pool } = fakePool([{ candidate_id: 'c1', status: 'approved', email: 'info@mirbren.fictional' }]);
  const app = await buildApp(pool);
  const reject = await app.inject({ method: 'POST', url: '/api/email-review/r1/reject', payload: {} });
  assert.equal(reject.statusCode, 409);
  await app.close();
});

test('odrzucenie zmienia status na odrzucony i kandydata na no_email, bez usuwania', async () => {
  const { pool, sql } = fakePool([{ candidate_id: 'c1', status: 'pending', email: 'info@mirbren.fictional' }]);
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: '/api/email-review/r1/reject', payload: {} });
  assert.equal(response.statusCode, 200);
  assert.ok(sql.some((text) => text.includes("SET status = 'rejected'")));
  assert.ok(sql.some((text) => text.includes("SET status = 'no_email'")));
  assert.ok(!sql.some((text) => /\bDELETE\b/i.test(text)));
  await app.close();
});
