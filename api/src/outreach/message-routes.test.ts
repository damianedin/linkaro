import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import { registerOutreachMessageRoutes } from './message-routes.js';

const COMPANY_ID = '0073c459-9363-4ec5-b33b-569bf75b523c';

/** Baza bez tabel szablonu (migracja 010 niezastosowana): zapytania o szablon kończą się błędem 42P01. */
function poolWithoutTemplateTables(): pg.Pool {
  const query = async (sql: string) => {
    if (sql.includes('outreach_template')) throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
    if (sql.includes('FROM companies')) {
      return {
        rows: [{ id: COMPANY_ID, name: 'JDB All Trades', email: 'info@ulmvex.fictional', status: 'pending', verification_status: 'needs_review', unsubscribe_token: 'tok' }],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  };
  return { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
}

async function buildApp() {
  const app = Fastify();
  registerOutreachMessageRoutes(app, poolWithoutTemplateTables(), {}, { admin: async () => undefined });
  await app.ready();
  return app;
}

test('podgląd wiadomości działa bez tabel szablonu: treść domyślna oznaczona jako szkic', async () => {
  const app = await buildApp();
  const response = await app.inject({ method: 'GET', url: `/api/outreach/companies/${COMPANY_ID}/preview` });
  assert.equal(response.statusCode, 200);
  const body = response.json() as { templateDraft: boolean; templateVersionNo: number; email: { subject: string; html: string } };
  assert.equal(body.templateDraft, true);
  assert.equal(body.templateVersionNo, 0);
  assert.ok(body.email.subject.length > 0);
  assert.match(body.email.html, /JDB All Trades/);
});

test('stan szablonu bez tabel zwraca pustą historię zamiast błędu 500', async () => {
  const app = await buildApp();
  const response = await app.inject({ method: 'GET', url: '/api/outreach/template' });
  assert.equal(response.statusCode, 200);
  const body = response.json() as { headVersionNo: number; active: unknown };
  assert.equal(body.headVersionNo, 0);
  assert.equal(body.active, null);
});

test('zapis wersji bez tabel szablonu daje 409 z jasnym powodem, nie 500', async () => {
  const app = await buildApp();
  const response = await app.inject({
    method: 'POST',
    url: '/api/outreach/template/versions',
    payload: { baseVersionNo: 0, content: (await import('./template-content.js')).DEFAULT_TEMPLATE_CONTENT },
  });
  assert.equal(response.statusCode, 409);
  assert.equal((response.json() as { error: { code: string } }).error.code, 'TEMPLATE_STORAGE_MISSING');
});
