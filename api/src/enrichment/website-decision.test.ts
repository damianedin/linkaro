import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import type { Config } from '../config.js';
import { registerEnrichmentRoutes } from './routes.js';
import { decideWebsite, type ProbableCandidate, type WebsiteDecisionState } from './website-decision.js';

const candidate: ProbableCandidate = { url: 'https://ulmval.fictional/', domain: 'ulmval.fictional' };
const probable: WebsiteDecisionState = { websiteStatus: 'probable', website: null, domain: null };
const COMPANY_ID = '6f1f0c5e-2a7b-4c1e-9d3a-0b8e5f7c1a21';

test('reject marks a probable company as not_found and audits it as rejected', () => {
  assert.deepEqual(decideWebsite(probable, candidate, 'reject'), {
    ok: true,
    websiteStatus: 'not_found',
    setWebsite: null,
    setDomain: null,
    auditAction: 'website_rejected_manually',
  });
});

test('accept sets confirmed website and empty domain from the candidate', () => {
  assert.deepEqual(decideWebsite(probable, candidate, 'accept'), {
    ok: true,
    websiteStatus: 'confirmed',
    setWebsite: { website: candidate.url, domain: candidate.domain },
    setDomain: candidate.domain,
    auditAction: 'website_accepted_manually',
  });
});

test('accept keeps an identical stored domain without rewriting it', () => {
  const state = { ...probable, domain: candidate.domain };
  const decision = decideWebsite(state, candidate, 'accept');
  assert.ok(decision.ok);
  assert.equal(decision.setDomain, null);
});

test('accept refuses when the company already has a website', () => {
  const state = { ...probable, website: 'https://vornval.fictional/' };
  assert.deepEqual(decideWebsite(state, candidate, 'accept'), { ok: false, code: 'WEBSITE_ALREADY_SET' });
});

test('accept refuses a candidate whose domain differs from the stored domain', () => {
  const state = { ...probable, domain: 'vornval.fictional' };
  assert.deepEqual(decideWebsite(state, candidate, 'accept'), { ok: false, code: 'DOMAIN_MISMATCH' });
});

test('either decision is refused for a company that is not probable', () => {
  const confirmed = { websiteStatus: 'confirmed', website: null, domain: null };
  assert.deepEqual(decideWebsite(confirmed, candidate, 'accept'), { ok: false, code: 'NOT_PROBABLE' });
  assert.deepEqual(decideWebsite(confirmed, candidate, 'reject'), { ok: false, code: 'NOT_PROBABLE' });
});

interface FakeRows {
  company: Record<string, unknown> | null;
  candidate: Record<string, unknown> | null;
}

function fakePool(rows: FakeRows) {
  const log: { sql: string; params: unknown[] }[] = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      log.push({ sql, params });
      if (sql.includes('FROM companies WHERE id')) return { rows: rows.company ? [rows.company] : [], rowCount: rows.company ? 1 : 0 };
      if (sql.includes('FROM company_websites')) return { rows: rows.candidate ? [rows.candidate] : [], rowCount: rows.candidate ? 1 : 0 };
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  const pool = { connect: async () => client } as unknown as pg.Pool;
  return { pool, log };
}

async function buildApp(pool: pg.Pool) {
  const app = Fastify();
  const allow = async () => undefined;
  registerEnrichmentRoutes(app, pool, {} as Config, { admin: allow, ingest: allow });
  await app.ready();
  return app;
}

const probableCompany = { source_code: 'companies_house', website_status: 'probable', website: null, domain: null };
const probableCandidate = { url: candidate.url, domain: candidate.domain, evidence: { nameOnPage: true, postcodeOnPage: true, numberNearName: false, companyNumberOnPage: false } };

function activityActions(log: { sql: string; params: unknown[] }[]): unknown[] {
  return log.filter((entry) => entry.sql.includes('INSERT INTO activity_log')).map((entry) => entry.params[0]);
}

test('route accept confirms the website, audits the decision and never touches e-mails', async () => {
  const { pool, log } = fakePool({ company: probableCompany, candidate: probableCandidate });
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: `/api/companies/${COMPANY_ID}/website-decision`, payload: { action: 'accept', url: candidate.url } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().website_status, 'confirmed');
  assert.deepEqual(activityActions(log), ['website_accepted_manually']);
  assert.ok(log.some((entry) => entry.sql.includes('COMMIT')));
  assert.equal(log.some((entry) => /\bemail\b/.test(entry.sql)), false);
  await app.close();
});

test('route reject marks not_found and audits the rejection', async () => {
  const { pool, log } = fakePool({ company: probableCompany, candidate: probableCandidate });
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: `/api/companies/${COMPANY_ID}/website-decision`, payload: { action: 'reject', url: candidate.url } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().website_status, 'not_found');
  assert.deepEqual(activityActions(log), ['website_rejected_manually']);
  await app.close();
});

test('route refuses a decision for a company that is not probable', async () => {
  const { pool, log } = fakePool({ company: { ...probableCompany, website_status: 'confirmed' }, candidate: probableCandidate });
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: `/api/companies/${COMPANY_ID}/website-decision`, payload: { action: 'accept', url: candidate.url } });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'NOT_PROBABLE');
  assert.deepEqual(activityActions(log), []);
  assert.ok(log.some((entry) => entry.sql.includes('ROLLBACK')));
  await app.close();
});

test('route returns 404 when the URL is not a probable candidate of the company', async () => {
  const { pool } = fakePool({ company: probableCompany, candidate: null });
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: `/api/companies/${COMPANY_ID}/website-decision`, payload: { action: 'accept', url: candidate.url } });
  assert.equal(response.statusCode, 404);
  assert.equal(response.json().error.code, 'CANDIDATE_NOT_FOUND');
  await app.close();
});

test('route rejects an invalid action with 422', async () => {
  const { pool } = fakePool({ company: probableCompany, candidate: probableCandidate });
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: `/api/companies/${COMPANY_ID}/website-decision`, payload: { action: 'maybe', url: candidate.url } });
  assert.equal(response.statusCode, 422);
  await app.close();
});

test('route refuses to change fixture (read-only) companies', async () => {
  const { pool } = fakePool({ company: { ...probableCompany, source_code: 'fixture' }, candidate: probableCandidate });
  const app = await buildApp(pool);
  const response = await app.inject({ method: 'POST', url: `/api/companies/${COMPANY_ID}/website-decision`, payload: { action: 'accept', url: candidate.url } });
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'FIXTURE_READ_ONLY');
  await app.close();
});
