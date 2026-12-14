import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import type { Config } from './config.js';
import { registerRoutes } from './routes.js';
import { respectManualOverrides } from './manual-edit.js';
import { planCompanyUpdate } from './enrichment/plan.js';

const ADMIN_PASSWORD = 'placeholder-admin-password';
const basicAuth = `Basic ${Buffer.from(`admin:${ADMIN_PASSWORD}`).toString('base64')}`;
const TARGET = '11111111-1111-4111-8111-111111111111';

function fakePool(): { pool: pg.Pool; calls: Array<{ sql: string; params: unknown[] }> } {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const handle = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('to_regclass')) return { rows: [{ t: 'company_manual_edits' }], rowCount: 1 };
    if (sql.includes('FROM companies c WHERE id = $1 FOR UPDATE')) {
      return params[0] === TARGET
        ? { rows: [{ source_code: 'companies_house', domain: null, email: 'user66@mirvex.fictional', phone: null, website: null, facebook_url: null, city: null, postcode: null, trading_name: null, instagram_url: null, address_line: null }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    return { rows: [], rowCount: 1 };
  };
  const client = { query: handle, release: () => undefined };
  return { pool: { query: handle, connect: async () => client } as unknown as pg.Pool, calls };
}

test('manual edit: written to the given LINKARO company_id with audit trail; manual website is not CONFIRMED; enrichment respects the override', async () => {
  const { pool, calls } = fakePool();
  const app = Fastify();
  registerRoutes(app, pool, { adminPassword: ADMIN_PASSWORD, ingestToken: 'i'.repeat(24), tavilyEnabled: false } as unknown as Config);
  await app.ready();
  const response = await app.inject({ method: 'POST', url: `/api/companies/${TARGET}/manual-edit`, headers: { authorization: basicAuth },
    payload: { changed_by: 'Oskar', changes: { phone: '01632 960 006', website: 'talvex.fictional' }, expected: { phone: null, website: null }, evidence: null } });
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().sent, false);

  // 1. Zapis trafia do właściwego company_id (UPDATE i dziennik), source = manual (domyślne w tabeli), kto i kiedy.
  const update = calls.find((c) => c.sql.startsWith('UPDATE companies SET'))!;
  assert.equal(update.params[0], TARGET);
  assert.match(update.sql, /WHERE id = \$1$/);
  const audit = calls.filter((c) => c.sql.includes('INSERT INTO company_manual_edits'));
  assert.deepEqual(audit.map((c) => [c.params[0], c.params[1], c.params[2], c.params[3], c.params[5]]),
    [[TARGET, 'phone', null, '01632 960 006', 'Oskar'], [TARGET, 'website', null, 'https://talvex.fictional/', 'Oskar']]);

  // 2. Ręczna strona: URL PROVIDED MANUALLY → status 'unknown' (do weryfikacji), nigdy 'confirmed'.
  const set = (column: string) => update.params[update.sql.split(', ').findIndex((part) => part.trim().startsWith(`${column} =`)) + 1];
  assert.equal(set('website_status'), 'unknown');
  assert.equal(set('website_source_url'), 'manual:Oskar');
  assert.ok(!update.params.includes('confirmed'));

  // Nieznany rekord: brak zapisu (bez dopasowania po nazwie).
  const before = calls.length;
  const missing = await app.inject({ method: 'POST', url: '/api/companies/22222222-2222-4222-8222-222222222222/manual-edit', headers: { authorization: basicAuth },
    payload: { changed_by: 'Oskar', changes: { phone: '01632 960 006' } } });
  assert.equal(missing.statusCode, 404);
  assert.ok(!calls.slice(before).some((c) => c.sql.startsWith('UPDATE companies') || c.sql.includes('INSERT INTO company_manual_edits')));
  await app.close();

  // 3. Enrichment nie nadpisuje ręcznej poprawki: zamiast zapisu – konflikt w historii; status strony zostaje.
  const state = { website: 'https://talvex.fictional/', domain: null, email: 'info@mirvex.fictional' };
  const plan = planCompanyUpdate({ ...state, website: null, email: null }, { url: 'https://vornval.fictional/', domain: 'vornval.fictional', level: 'confirmed', method: 'search', evidence: [] } as never,
    [{ email: 'hello@vornval.fictional', kind: 'general', sourcePageUrl: 'https://vornval.fictional/contact', mxStatus: 'ok' }]);
  assert.ok(plan.setWebsite && plan.setEmail, 'without override the automation would fill both');
  const guarded = respectManualOverrides(plan, new Set(['website', 'email', 'facebook_url']), state);
  assert.equal(guarded.plan.setWebsite, null);
  assert.equal(guarded.plan.setEmail, null);
  assert.equal(guarded.keepWebsiteStatus, true);
  assert.equal(guarded.skipFacebook, true);
  assert.deepEqual(guarded.plan.conflicts.map((c) => c.field).sort(), ['email', 'website']);
});
