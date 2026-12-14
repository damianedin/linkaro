import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import type { Config } from './config.js';
import { registerRoutes } from './routes.js';

const PASSWORD = 'placeholder-admin-password';

interface Recorded {
  sql: string;
  params: unknown[];
}

function recordingPool(): { pool: pg.Pool; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows: [{ n: 0, real: 0, legacy_base: 0, companies_house: 0, fixture: 0 }], rowCount: 1 };
    },
  } as unknown as pg.Pool;
  return { pool, calls };
}

async function listCalls(url: string): Promise<Recorded[]> {
  const { pool, calls } = recordingPool();
  const app = Fastify();
  registerRoutes(app, pool, { adminPassword: PASSWORD, ingestToken: 'x'.repeat(16), panelHtmlPath: '/nonexistent' } as unknown as Config);
  await app.ready();
  const auth = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString('base64')}`;
  const response = await app.inject({ method: 'GET', url, headers: { authorization: auth } });
  assert.equal(response.statusCode, 200, response.body);
  await app.close();
  return calls;
}

test('status filter uses a bound parameter ($1), not a bare number', async () => {
  const calls = await listCalls('/api/companies?status=pending&source=real');
  const list = calls.find((c) => c.sql.includes('ORDER BY lower(c.name), c.id'));
  assert.ok(list, 'zapytanie listy wykonane');
  assert.match(list.sql, /status = \$1\b/);
  assert.doesNotMatch(list.sql, /status = \d/);
  assert.equal(list.params[0], 'pending');
});

test('probable filter binds only sources and placeholders that exist', async () => {
  const calls = await listCalls('/api/companies?status=pending&contact=website_probable&source=companies_house');
  const list = calls.find((c) => c.sql.includes('ORDER BY lower(c.name), c.id'));
  assert.ok(list, 'zapytanie listy wykonane');
  assert.match(list.sql, /website_status = 'probable'/);
  const placeholders = [...list.sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(placeholders.every((n) => n <= list.params.length), 'każdy placeholder ma parametr');
});
