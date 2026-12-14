import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import pg from 'pg';
import { claimRoutesEnabled, PgRateLimiter, registerClaimRoutes, WindowLimiter, type ClaimCodeSender } from './claim-routes.js';

const ORIGIN = 'https://linkaro.co.uk';
const noDb = { query: async () => { throw new Error('no db'); }, connect: async () => { throw new Error('no db'); } } as unknown as pg.Pool;
const denyAdmin = async (_request: unknown, reply: { code: (n: number) => { send: (b: unknown) => Promise<unknown> } }) => { await reply.code(401).send({ error: 'auth' }); };

const validBody = {
  company_id: '00000000-0000-4000-8000-000000000001',
  name: 'Jane Owner',
  email: 'user47@vexbren.fictional',
  method: 'manual_document',
  consent: true,
};

test('claim routes require CLAIMS_ENABLED exactly true', () => {
  assert.equal(claimRoutesEnabled({}), false);
  assert.equal(claimRoutesEnabled({ CLAIMS_ENABLED: '1' }), false);
  assert.equal(claimRoutesEnabled({ CLAIMS_ENABLED: 'true' }), true);
});

test('WindowLimiter allows the limit within the window and resets after it', () => {
  let now = 0;
  const limiter = new WindowLimiter(2, 1000, () => now);
  assert.equal(limiter.allow('a'), true);
  assert.equal(limiter.allow('a'), true);
  assert.equal(limiter.allow('a'), false);
  assert.equal(limiter.allow('b'), true, 'keys are independent');
  now = 1001;
  assert.equal(limiter.allow('a'), true);
});

test('public claim routes fail closed without a configured origin and reject foreign origins (CSRF)', async () => {
  const closed = Fastify();
  registerClaimRoutes(closed, noDb, { admin: denyAdmin as never }, { allowedOrigin: null });
  await closed.ready();
  assert.equal((await closed.inject({ method: 'POST', url: '/api/claims', headers: { origin: ORIGIN }, payload: validBody })).statusCode, 403);

  const app = Fastify();
  registerClaimRoutes(app, noDb, { admin: denyAdmin as never }, { allowedOrigin: ORIGIN });
  await app.ready();
  assert.equal((await app.inject({ method: 'POST', url: '/api/claims', headers: { origin: 'https://evil.example' }, payload: validBody })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/claims', payload: validBody })).statusCode, 403, 'missing Origin');
  await closed.close();
  await app.close();
});

test('public claim submit validates input, honeypot and consent, and is rate limited per IP', async () => {
  const app = Fastify();
  registerClaimRoutes(app, noDb, { admin: denyAdmin as never }, { allowedOrigin: ORIGIN, submitLimiter: new WindowLimiter(3, 60_000) });
  await app.ready();
  const post = (payload: object) => app.inject({ method: 'POST', url: '/api/claims', headers: { origin: ORIGIN }, payload });
  assert.equal((await post({ ...validBody, consent: false })).statusCode, 422);
  assert.equal((await post({ ...validBody, website_url: 'http://spam' })).statusCode, 422, 'honeypot');
  // Trzecie żądanie przechodzi walidację; błąd bazy daje ogólną odpowiedź 202 bez szczegółów.
  const generic = await post(validBody);
  assert.equal(generic.statusCode, 202);
  assert.deepEqual(Object.keys(generic.json()).sort(), ['message', 'status']);
  assert.equal((await post(validBody)).statusCode, 429);
  await app.close();
});

test('public claim page: served without DB, company lookup exposes only name + city, rejects bad ids, is rate limited', async () => {
  const rows: Record<string, { name: string; city: string | null; email: string }> = { '00000000-0000-4000-8000-000000000001': { name: 'ACME LTD', city: 'Leeds', email: 'user48@talbren.fictional' } };
  const db = { query: async (_sql: string, params: string[]) => ({ rows: rows[params[0]!] ? [rows[params[0]!]] : [] }) } as unknown as pg.Pool;
  const app = Fastify();
  registerClaimRoutes(app, db, { admin: denyAdmin as never }, { allowedOrigin: ORIGIN, publicDir: new URL('../../public/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), lookupLimiter: new WindowLimiter(2, 60_000) });
  const page = await app.inject({ method: 'GET', url: '/claim' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /free · no charge/);
  assert.doesNotMatch(page.body, /<script>(?!<\/script>)/, 'no inline script (CSP script-src self)');
  const found = await app.inject({ method: 'GET', url: '/api/claims/company/00000000-0000-4000-8000-000000000001' });
  assert.deepEqual(Object.keys(found.json()).sort(), ['city', 'claim', 'name', 'verification']);
  assert.equal((await app.inject({ method: 'GET', url: '/api/claims/company/not-a-uuid' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/claims/company/00000000-0000-4000-8000-000000000009' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/claims/company/00000000-0000-4000-8000-000000000001' })).statusCode, 429);
  await app.close();
});

test('verify route validates the code format and admin routes are guarded', async () => {
  const app = Fastify();
  registerClaimRoutes(app, noDb, { admin: denyAdmin as never }, { allowedOrigin: ORIGIN });
  await app.ready();
  const id = '00000000-0000-4000-8000-000000000002';
  assert.equal((await app.inject({ method: 'POST', url: `/api/claims/${id}/verify`, headers: { origin: ORIGIN }, payload: { code: '12ab56' } })).statusCode, 422);
  assert.equal((await app.inject({ method: 'POST', url: '/api/claims/not-a-uuid/verify', headers: { origin: ORIGIN }, payload: { code: '900001' } })).statusCode, 422);
  for (const [method, url] of [['GET', '/api/admin/claims'], ['POST', `/api/admin/claims/${id}/decision`], ['POST', `/api/admin/claims/${id}/apply-updates`], ['POST', `/api/admin/claims/${id}/officer-check`], ['POST', `/api/admin/claims/${id}/updates`]] as const) {
    assert.equal((await app.inject({ method, url, payload: {} })).statusCode, 401, url);
  }
  await app.close();
});

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

integration('claim HTTP flow on the test copy: submit → code (fake sender) → verify → human decision; system actor refused', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const sent: { to: string; code: string }[] = [];
  const sender: ClaimCodeSender = { send: async (to, code) => { sent.push({ to, code }); } };
  const app = Fastify();
  registerClaimRoutes(app, pool, { admin: async () => undefined }, { allowedOrigin: ORIGIN, sender });
  await app.ready();
  const client = await pool.connect();
  try {
    // Osobny wiersz testowy (OFFSET 5), aby nie kolidować z claims-store.test (OFFSET 3/4).
    const company = (await client.query<{ id: string; domain: string }>(
      `SELECT id, domain FROM companies WHERE domain IS NOT NULL ORDER BY id OFFSET 5 LIMIT 1`,
    )).rows[0];
    assert.ok(company, 'test copy needs a company with a domain');
    await client.query(`DELETE FROM business_claims WHERE company_id = $1`, [company.id]);
    const submitted = await app.inject({
      method: 'POST', url: '/api/claims', headers: { origin: ORIGIN },
      payload: { ...validBody, company_id: company.id, email: `owner@${company.domain}`, method: 'email_domain' },
    });
    assert.equal(submitted.statusCode, 202);
    const body = submitted.json();
    assert.equal(body.verification, 'code_sent');
    assert.equal(sent.length, 1);
    const wrong = await app.inject({ method: 'POST', url: `/api/claims/${body.claim_id}/verify`, headers: { origin: ORIGIN }, payload: { code: sent[0]!.code === '000000' ? '900006' : '000000' } });
    assert.equal(wrong.json().result, 'wrong');
    const ok = await app.inject({ method: 'POST', url: `/api/claims/${body.claim_id}/verify`, headers: { origin: ORIGIN }, payload: { code: sent[0]!.code } });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json().result, 'ok');
    const system = await app.inject({ method: 'POST', url: `/api/admin/claims/${body.claim_id}/decision`, payload: { approve: true, decided_by: 'system' } });
    assert.equal(system.statusCode, 409, 'system actor cannot approve');
    const human = await app.inject({ method: 'POST', url: `/api/admin/claims/${body.claim_id}/decision`, payload: { approve: true, decided_by: 'Oskar' } });
    assert.equal(human.statusCode, 200);
    const list = await app.inject({ method: 'GET', url: '/api/admin/claims' });
    assert.ok(list.json().items.some((item: { id: string; status: string }) => item.id === body.claim_id && item.status === 'approved'));
  } finally {
    await client.query(`DELETE FROM business_claims WHERE claimant_name = 'Jane Owner'`).catch(() => undefined);
    client.release();
    await app.close();
    await pool.end();
  }
});

integration('PgRateLimiter survives an API restart (new instance) and keys are stored hashed', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const key = `test-ip-${Date.now()}`;
  try {
    const first = new PgRateLimiter(pool, 'submit', 2, 60_000);
    assert.equal(await first.allow(key), true);
    assert.equal(await first.allow(key), true);
    const afterRestart = new PgRateLimiter(pool, 'submit', 2, 60_000);
    assert.equal(await afterRestart.allow(key), false);
    const plain = await pool.query(`SELECT count(*)::int AS n FROM claim_rate_events WHERE key_hash LIKE $1`, [`%${key}%`]);
    assert.equal(plain.rows[0].n, 0);
  } finally {
    await pool.end();
  }
});