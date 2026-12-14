import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import type pg from 'pg';
import { automationEnabled, registerControlRoutes } from './control.js';
import { sendReadinessBlockers } from './manual-send.js';
import type { OutreachSendService } from './send-service.js';

/** Atrapa bazy: app_settings + activity_log w pamięci. */
function setup() {
  const settings = new Map<string, { enabled: boolean }>();
  const log: unknown[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.startsWith('INSERT INTO app_settings')) settings.set(params[0] as string, JSON.parse(params[1] as string) as { enabled: boolean });
    if (sql.startsWith('INSERT INTO activity_log')) log.push(JSON.parse(params[0] as string));
    if (sql.includes("key = 'social_posting'")) return { rows: settings.has('social_posting') ? [{ enabled: settings.get('social_posting')!.enabled }] : [] };
    if (sql.includes("key = 'automation_master'")) return { rows: settings.has('automation_master') ? [{ enabled: settings.get('automation_master')!.enabled }] : [] };
    return { rows: [] };
  };
  const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
  let compliance = false;
  let tidyrowOnly = false;
  const outreach = () => settings.get('outreach_master')?.enabled === true;
  const service = {
    isAutoEnabled: async () => settings.get('auto_send')?.enabled === true,
    outreachGates: async () => ({ outreachEnabled: outreach(), complianceReviewed: compliance, complianceRecorded: compliance || tidyrowOnly }),
    outreachStates: async () => [{ status: 'APPROVED_FOR_CONTACT' }],
    readiness: async () => ({ blockers: sendReadinessBlockers({ outreachEnabled: outreach(), complianceReviewed: compliance, legalRulesApproved: true, smtpConfigured: true, smtpSecretPresent: true, publicUrlSet: true, hasActiveTemplate: true }) }),
  } as unknown as OutreachSendService;
  const app = Fastify();
  registerControlRoutes(app, pool, service, { admin: async (request, reply) => { if (request.headers.authorization !== 'admin') return reply.code(401).send({}); } });
  const post = (name: string, enabled: boolean, headers = { authorization: 'admin' }) => app.inject({ method: 'POST', url: '/api/control', headers, payload: { name, enabled, by: 'Oskar', confirm: true } });
  return { app, pool, settings, log, post, review: () => { compliance = true; }, acceptTidyrowOnly: () => { tidyrowOnly = true; } };
}

test('control: safe defaults, blockers stop switching on, stop is immediate and keeps state', async () => {
  const { pool, settings, log, post, review } = setup();
  assert.equal(await automationEnabled(pool), true);
  const state = (await post('automation', true)).json();
  assert.deepEqual([state.auto_send, state.outreach, state.social_posting, state.queue.waiting], [false, false, false, 1]);
  const blocked = await post('outreach', true);
  assert.equal(blocked.statusCode, 409);
  assert.deepEqual(blocked.json().blockers.map((b: { code: string }) => b.code), ['compliance_review_required']);
  assert.equal(settings.has('outreach_master'), false, 'nothing written when blocked');
  assert.equal((await post('outreach', true, { authorization: 'phone' })).statusCode, 401);
  review();
  // Dwa poziomy: auto-wysyłkę można ustawić przy STOP (każda wysyłka i tak sprawdza oba przełączniki).
  assert.equal((await post('auto_send', true)).statusCode, 200);
  assert.equal((await post('auto_send', false)).statusCode, 200);
  assert.equal((await post('outreach', true)).statusCode, 200);
  assert.equal((await post('outreach', false)).statusCode, 200);
  assert.equal(settings.get('outreach_master')!.enabled, false);
  assert.deepEqual(log.at(-1), { switch: 'outreach', from: true, to: false, by: 'Oskar' });
});

test('n8n gate: publishing follows only its own switch; STOP blocks external contact', async () => {
  const { app, post } = setup();
  const gate = async () => (await app.inject({ method: 'GET', url: '/api/control/gate' })).json();
  assert.deepEqual(await gate(), { automation: true, publish: false, external_contact: false });
  await post('social_posting', true);
  assert.equal((await gate()).publish, true);
  await post('automation', false);
  assert.deepEqual(await gate(), { automation: false, publish: true, external_contact: false });
});

test('a Tidyrow-only acceptance allows the switch but keeps LINKARO contact closed', async () => {
  const { app, post, acceptTidyrowOnly } = await setup();
  acceptTidyrowOnly();
  assert.equal((await post('outreach', true)).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/control/gate' })).json().external_contact, false);
});
