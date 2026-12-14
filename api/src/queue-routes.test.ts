import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import type { Config } from './config.js';
import { registerRoutes } from './routes.js';

const ADMIN_PASSWORD = 'placeholder-admin-password';
const basicAuth = `Basic ${Buffer.from(`admin:${ADMIN_PASSWORD}`).toString('base64')}`;

function fakePool(): { pool: pg.Pool; sql: string[] } {
  const sql: string[] = [];
  const query = async (text: string) => {
    sql.push(text);
    if (text.includes('GROUP BY 1')) return { rows: [{ status: 'pending', n: 48 }, { status: 'failed', n: 2 }], rowCount: 2 };
    if (text.includes('FROM companies_awaiting_contact')) {
      return { rows: [{ id: 'q1', name: 'ROSEMOUNT INDUSTRIAL LIMITED', enrichment_status: 'pending', enrichment_attempts: 1 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  return { pool: { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool, sql };
}

async function buildApp(pool: pg.Pool) {
  const app = Fastify();
  registerRoutes(app, pool, { adminPassword: ADMIN_PASSWORD, ingestToken: 'i'.repeat(24), tavilyEnabled: false } as unknown as Config);
  await app.ready();
  return app;
}

test('kolejka wymaga logowania administratora', async () => {
  const { pool, sql } = fakePool();
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'GET', url: '/api/queue' });
  assert.equal(response.statusCode, 401);
  assert.equal(sql.length, 0);
});

test('kolejka zwraca firmy i podsumowanie stanów, tylko odczyt', async () => {
  const { pool, sql } = fakePool();
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'GET', url: '/api/queue?limit=10', headers: { authorization: basicAuth } });
  assert.equal(response.statusCode, 200);
  const body = response.json() as { total: number; by_status: Record<string, number>; items: Array<{ id: string }> };
  assert.equal(body.total, 50);
  assert.deepEqual(body.by_status, { pending: 48, failed: 2 });
  assert.equal(body.items[0]?.id, 'q1');
  assert.ok(sql.every((text) => /^\s*SELECT/i.test(text)), 'żadnych zapisów');
});

test('kolejka odrzuca limit ponad 100', async () => {
  const { pool } = fakePool();
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'GET', url: '/api/queue?limit=500', headers: { authorization: basicAuth } });
  assert.equal(response.statusCode, 422);
});
