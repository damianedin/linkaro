import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAIM_SQL, PENDING_COUNT_SQL, runEnrichmentBatch } from './runner.js';
import { fakeEnrichmentPool, fetcherFor } from './test-fakes.js';

const MANUAL_BASE = {
  id: '44444444-4444-4444-8444-444444444444',
  city: 'Glasgow',
  postcode: 'G11AA',
  domain: null,
  email: null,
  enrichment_attempts: 0,
};

const HOME_NAME_AND_POSTCODE = `<html><body><h1>Own Site Ltd</h1><p>Office cleaning in Glasgow G1 1AA</p></body></html>`;
const HOME_NAME_AND_NUMBER = `<html><body><p>Own Site Ltd is registered in Scotland, company number SC900002.</p>
  <a href="mailto:hello@valval.fictional">hello</a><p>Web design by user16@quilbren.fictional</p></body></html>`;

test('kolejka obejmuje firmy manual i Companies House, bez fixture i legacy_base', () => {
  for (const sql of [CLAIM_SQL, PENDING_COUNT_SQL]) {
    assert.ok(sql.includes("'companies_house'"), 'CH nadal w kolejce');
    assert.ok(sql.includes("'manual'"), 'ręczne firmy w kolejce');
    assert.ok(!sql.includes("'fixture'"), 'fixture poza kolejką');
    assert.ok(!sql.includes("'legacy_base'"), 'legacy poza kolejką');
  }
});

test('ręczna vornvex bez strony: nic nie jest potwierdzane ani zapisywane', async () => {
  const company = { ...MANUAL_BASE, name: 'Nowa vornvex Ltd', company_number: null, website: null };
  const { fetcher } = fetcherFor({});
  const { pool, calls } = fakeEnrichmentPool(company);

  const summary = await runEnrichmentBatch({ pool, fetcher, search: null, checkMx: async () => 'ok' }, 1);

  assert.equal(summary.websitesConfirmed, 0);
  assert.equal(summary.emailsStored, 0);
  assert.equal(calls.filter((c) => c.sql.includes('INSERT INTO company_emails')).length, 0);
});

test('ręcznie wpisana strona bez numeru rejestrowego pozostaje „probable” i nie daje e-maili', async () => {
  const company = {
    ...MANUAL_BASE,
    name: 'Own Site Ltd',
    company_number: 'SC900002',
    website: 'https://valval.fictional/',
    domain: 'valval.fictional',
  };
  const { fetcher } = fetcherFor({ 'https://valval.fictional/': HOME_NAME_AND_POSTCODE });
  const { pool, calls } = fakeEnrichmentPool(company);

  const summary = await runEnrichmentBatch({ pool, fetcher, search: null, checkMx: async () => 'ok' }, 1);

  assert.equal(summary.websitesConfirmed, 0, 'wpisana strona nie jest potwierdzona bez dowodu');
  assert.equal(calls.filter((c) => c.sql.includes('INSERT INTO company_emails')).length, 0);
  const site = calls.find((c) => c.sql.includes('INSERT INTO company_websites'));
  assert.equal(site?.params[4], 'probable');
});

test('ręczna vornvex z dowodem (nazwa obok numeru) dostaje te same reguły co CH: e-maile tylko z jej domeny', async () => {
  const company = {
    ...MANUAL_BASE,
    name: 'Own Site Ltd',
    company_number: 'SC900002',
    website: 'https://valval.fictional/',
    domain: 'valval.fictional',
  };
  const { fetcher } = fetcherFor({ 'https://valval.fictional/': HOME_NAME_AND_NUMBER });
  const { pool, calls } = fakeEnrichmentPool(company);

  const summary = await runEnrichmentBatch({ pool, fetcher, search: null, checkMx: async () => 'ok' }, 1);

  assert.equal(summary.websitesConfirmed, 1);
  const emails = calls
    .filter((c) => c.sql.includes('INSERT INTO company_emails'))
    .map((c) => c.params[1]);
  assert.deepEqual(emails, ['hello@valval.fictional'], 'adres innej domeny (quilbren.fictional) odrzucony');
});
