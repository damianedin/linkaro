import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import pg from 'pg';
import { growthRoutesEnabled, registerGrowthRoutes } from './routes.js';

test('growth routes exist only when GROWTH_V2_ENABLED is exactly true', () => {
  assert.equal(growthRoutesEnabled({}), false);
  assert.equal(growthRoutesEnabled({ growthV2Enabled: false }), false);
  assert.equal(growthRoutesEnabled({ growthV2Enabled: true }), true);
  assert.equal(growthRoutesEnabled({ growthV2ReadonlyApi: true }), true, 'read-only API flag without the Brave ledger');
  assert.equal(growthRoutesEnabled({ growthV2ReadonlyApi: false, growthV2Enabled: false }), false);
});

test('admin guard runs before every growth route and validation rejects bad input', async () => {
  const pool = { query: async () => { throw new Error('no db'); }, connect: async () => { throw new Error('no db'); } } as unknown as pg.Pool;
  const app = Fastify();
  registerGrowthRoutes(app, pool, { admin: async (_request, reply) => { await reply.code(401).send({ error: 'auth' }); } });
  await app.ready();
  for (const url of ['/api/growth/metrics', '/api/growth/recovery', '/api/growth/identity?ch=01234567', '/api/growth/pipeline']) {
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401, url);
  }
  const open = Fastify();
  registerGrowthRoutes(open, pool, { admin: async () => undefined });
  await open.ready();
  assert.equal((await open.inject({ method: 'GET', url: '/api/growth/identity' })).statusCode, 422);
  assert.equal((await open.inject({ method: 'GET', url: '/api/growth/identity?domain=<x>' })).statusCode, 422);
  assert.equal((await open.inject({ method: 'GET', url: '/api/growth/recovery?limit=99999' })).statusCode, 422);
  assert.equal((await open.inject({ method: 'POST', url: '/api/growth/metrics' })).statusCode, 404, 'no write routes');
  await app.close();
  await open.close();
});

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

integration('growth routes on the test copy: metrics, offline recovery and identity lookup respond read-only', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const app = Fastify();
  registerGrowthRoutes(app, pool, { admin: async () => undefined });
  await app.ready();
  try {
    const metrics = await app.inject({ method: 'GET', url: '/api/growth/metrics' });
    assert.equal(metrics.statusCode, 200);
    assert.ok(metrics.json().candidates.total > 0);
    const recovery = await app.inject({ method: 'GET', url: '/api/growth/recovery?limit=50' });
    assert.equal(recovery.statusCode, 200);
    assert.equal(recovery.json().mode, 'offline');
    const identity = await app.inject({ method: 'GET', url: '/api/growth/identity?domain=ulmtal.fictional' });
    assert.deepEqual(identity.json(), { matches: [] });
  } finally {
    await app.close();
    await pool.end();
  }
});
