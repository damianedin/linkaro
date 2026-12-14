import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import { DEFAULT_AUTO_DISCOVERY, parseAutoDiscovery, type Config } from '../config.js';
import { registerDiscoveryRoutes } from './routes.js';

test('ustawienia automatycznego zlecenia: brak zmiennych = wartości domyślne', () => {
  assert.deepEqual(parseAutoDiscovery({}), DEFAULT_AUTO_DISCOVERY);
});

test('ustawienia automatycznego zlecenia: błędne kody SIC i cel są odrzucane', () => {
  const parsed = parseAutoDiscovery({ AUTO_DISCOVERY_SIC_CODES: '81210, abc, 1234, 81210, 43220', AUTO_DISCOVERY_TARGET: '9999', AUTO_DISCOVERY_REGION: 'Highland' });
  assert.deepEqual(parsed.sicCodes, ['81210', '43220']);
  assert.equal(parsed.targetCount, DEFAULT_AUTO_DISCOVERY.targetCount);
  assert.equal(parsed.regionFilter, 'Highland');
});

interface Call {
  sql: string;
  params: unknown[];
}

function fakePool(activeJob: boolean): { pool: pg.Pool; calls: Call[] } {
  const calls: Call[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes("status IN ('queued', 'running')")) {
      return activeJob ? { rows: [{ id: 'job-1', status: 'running' }], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO discovery_jobs')) return { rows: [{ id: 'job-new' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
  return { pool, calls };
}

async function buildApp(pool: pg.Pool, companiesHouseApiKey: string | null) {
  const app = Fastify();
  const config = { companiesHouseApiKey, fixtureSourceEnabled: false, autoDiscovery: DEFAULT_AUTO_DISCOVERY } as unknown as Config;
  const allow = async () => undefined;
  registerDiscoveryRoutes(app, pool, config, { admin: allow, ingest: allow });
  await app.ready();
  return app;
}

test('codzienne zlecenie powstaje z konfiguracji, gdy żadne nie trwa', async () => {
  const { pool, calls } = fakePool(false);
  const app = await buildApp(pool, 'ch-key-900001');
  const response = await app.inject({ method: 'POST', url: '/api/discovery/auto' });
  assert.equal(response.statusCode, 201);
  const insert = calls.find((c) => c.sql.includes('INSERT INTO discovery_jobs'));
  assert.ok(insert);
  assert.deepEqual(insert.params, [DEFAULT_AUTO_DISCOVERY.sicCodes, DEFAULT_AUTO_DISCOVERY.regionFilter, DEFAULT_AUTO_DISCOVERY.targetCount]);
  assert.ok(calls.some((c) => c.sql.includes('pg_advisory_xact_lock')));
});

test('codzienne zlecenie nie powstaje, gdy inne czeka lub trwa', async () => {
  const { pool, calls } = fakePool(true);
  const app = await buildApp(pool, 'ch-key-900001');
  const response = await app.inject({ method: 'POST', url: '/api/discovery/auto' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { created: false, reason: 'active_job', job_id: 'job-1', status: 'running' });
  assert.equal(calls.filter((c) => c.sql.includes('INSERT INTO discovery_jobs')).length, 0);
});

test('bez klucza Companies House zlecenie nie powstaje', async () => {
  const { pool, calls } = fakePool(false);
  const app = await buildApp(pool, null);
  const response = await app.inject({ method: 'POST', url: '/api/discovery/auto' });
  assert.equal(response.statusCode, 409);
  assert.equal(calls.length, 0);
});
