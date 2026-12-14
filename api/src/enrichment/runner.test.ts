import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { CLAIM_SQL, runEnrichmentBatch } from './runner.js';
import type { FetchResult, PageFetcher } from './fetcher.js';
import type { WebSearchProvider } from './search.js';

test('claim query only selects Companies House and manual companies (never fixture or legacy rows)', () => {
  assert.match(CLAIM_SQL, /source_code IN \('companies_house', 'manual'\)/);
  assert.doesNotMatch(CLAIM_SQL, /fixture|legacy_base/);
  assert.match(CLAIM_SQL, /FOR UPDATE SKIP LOCKED/);
});

const HOME = `<html><body><h1>zanbren Ltd</h1><p>Registered No SC900001, Glasgow G1 1AA</p>
  <a href="/contact">Contact</a></body></html>`;
const CONTACT = `<html><body><a href="mailto:info@zanbren.co.uk">info</a>
  <p>Jane Doe: user43.user43@zanbren.co.uk</p><p>design: user16@quilbren.fictional</p></body></html>`;

/** Fałszywy klient pg: rozpoznaje zapytania po fragmencie SQL i zapamiętuje parametry. */
function fakePool(company: Record<string, unknown>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const handle = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('UPDATE companies') && sql.includes('SKIP LOCKED')) return { rows: [company], rowCount: 1 };
    if (sql.includes('count(*)')) return { rows: [{ n: 0 }], rowCount: 1 };
    if (sql.includes('FOR UPDATE')) return { rows: [{ website: null, domain: null, email: null }], rowCount: 1 };
    if (sql.includes('INSERT INTO company_emails')) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const client = { query: handle, release: () => undefined };
  const pool = { query: handle, connect: async () => client };
  return { pool: pool as unknown as pg.Pool, calls };
}

const fetcher: PageFetcher = {
  async fetchHtml(url: URL): Promise<FetchResult> {
    if (url.href === 'https://zanbren.co.uk/') return { ok: true, url, html: HOME };
    if (url.href === 'https://zanbren.co.uk/contact') return { ok: true, url, html: CONTACT };
    return { ok: false, reason: 'status' };
  },
};

const COMPANY = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'zanbren Ltd',
  city: 'Glasgow',
  company_number: 'SC900001',
  postcode: 'G11AA',
  website: null,
  domain: null,
  email: null,
  enrichment_attempts: 0,
};

/** Źródło wyszukiwarki zwracające wskazany adres (bez realnych wywołań sieciowych). */
function searchReturning(url: string): WebSearchProvider {
  return { code: 'brave', halted: false, beginBatch: async () => {}, search: async () => [url] } as unknown as WebSearchProvider;
}

test('domena zgadnięta z nazwy: treść potwierdza co najwyżej „probable”, e-maile nie są zapisywane', async () => {
  const { pool, calls } = fakePool(COMPANY);
  const summary = await runEnrichmentBatch({ pool, fetcher, search: null, checkMx: async () => 'ok' }, 1);

  assert.equal(summary.claimed, 1);
  assert.equal(summary.websitesConfirmed, 0);
  assert.equal(summary.emailsStored, 0);
  assert.equal(summary.failed, 0);
  const update = calls.find((c) => c.sql.startsWith('UPDATE companies SET enrichment_status'));
  assert.ok(update, 'company update executed');
  assert.ok(!update.params.includes('confirmed'), 'zgadnięta domena nie może być potwierdzona');
  assert.ok(calls.some((c) => c.sql.includes('INSERT INTO company_websites')));
});

test('confirmed site z wyszukiwarki: stores website, emails with source, and sets only the general address', async () => {
  const { pool, calls } = fakePool(COMPANY);
  const summary = await runEnrichmentBatch(
    { pool, fetcher, search: searchReturning('https://zanbren.co.uk/'), checkMx: async () => 'ok' },
    1,
  );

  assert.equal(summary.claimed, 1);
  assert.equal(summary.websitesConfirmed, 1);
  assert.equal(summary.emailsStored, 2);
  assert.equal(summary.failed, 0);

  const update = calls.find((c) => c.sql.startsWith('UPDATE companies SET enrichment_status'));
  assert.ok(update, 'company update executed');
  assert.ok(update.params.includes('info@zanbren.co.uk'), 'general mailbox chosen');
  assert.ok(update.params.includes('confirmed'));
  assert.ok(!update.params.includes('user16@quilbren.fictional'), 'third-party address never stored');
  assert.ok(calls.some((c) => c.sql.includes('INSERT INTO company_websites')));
  assert.ok(calls.some((c) => c.sql.includes('INSERT INTO company_contact_history')));
  assert.ok(calls.some((c) => c.sql.includes('BEGIN')) && calls.some((c) => c.sql.includes('COMMIT')));
});

test('a failing company is retried with backoff and marked failed after the attempt limit', async () => {
  const company = { id: '22222222-2222-4222-8222-222222222222', name: 'zanbren Ltd', city: null, company_number: 'SC900001', postcode: null, website: null, domain: null, email: null, enrichment_attempts: 2 };
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const handle = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('SKIP LOCKED')) return { rows: [company], rowCount: 1 };
    if (sql.includes('count(*)')) return { rows: [{ n: 0 }], rowCount: 1 };
    if (sql.includes('FOR UPDATE')) throw new Error('db down');
    return { rows: [], rowCount: 0 };
  };
  const client = { query: handle, release: () => undefined };
  const pool = { query: handle, connect: async () => client } as unknown as pg.Pool;
  const summary = await runEnrichmentBatch({ pool, fetcher, search: null, checkMx: async () => 'ok' }, 1);
  assert.equal(summary.failed, 1);
  const failure = calls.find((c) => c.sql.includes('enrichment_last_error'));
  assert.ok(failure);
  assert.equal(failure.params[0], company.id);
  assert.equal(failure.params[2], 3, 'attempt limit');
});

/** Wyszukiwarka zwracająca jeden adres (bez kosztów, bez sieci). */
function singleResultSearch(url: string) {
  return {
    code: 'tavily' as const,
    halted: false,
    beginBatch: async () => undefined,
    search: async () => [url],
  };
}

/** Strona główna + opcjonalna podstrona kontaktu; liczy żądania, żeby sprawdzić, czy e-maile nie są zbierane. */
function siteFetcher(homeUrl: string, homeHtml: string, contactHtml: string) {
  const requested: string[] = [];
  const fetcher: PageFetcher = {
    async fetchHtml(url: URL): Promise<FetchResult> {
      requested.push(url.href);
      if (url.href === homeUrl) return { ok: true, url, html: homeHtml };
      if (url.href === `${homeUrl}contact`) return { ok: true, url, html: contactHtml };
      return { ok: false, reason: 'status' };
    },
  };
  return { fetcher, requested };
}

const VARNOCK_HOME = `<html><body>
  <h1>mirval</h1>
  <p>mirval Ltd Unit 16, Dalfaber Industrial Estate, Aviemore PH22 1ST</p>
  <footer>&copy; 2026 Varnock Group</footer>
  <a href="/contact">Contact</a></body></html>`;
const VARNOCK_CONTACT = `<html><body><a href="mailto:info@mirval.co.uk">info</a></body></html>`;

test('regresja: nazwa grupy i kod pocztowy bez numeru rejestrowego → tylko ręczna weryfikacja', async () => {
  const company = {
    id: '33333333-3333-4333-8333-333333333333',
    name: 'VARNOCK GROUP LTD',
    city: 'Aviemore',
    company_number: 'SC900003',
    postcode: 'PH22 1ST',
    website: null,
    domain: null,
    email: null,
    enrichment_attempts: 0,
  };
  const { pool, calls } = fakePool(company);
  const { fetcher, requested } = siteFetcher('https://mirval.co.uk/', VARNOCK_HOME, VARNOCK_CONTACT);
  const summary = await runEnrichmentBatch(
    { pool, fetcher, search: singleResultSearch('https://mirval.co.uk/'), checkMx: async () => 'ok' },
    1,
  );

  assert.equal(summary.websitesConfirmed, 0, 'probable nie liczy się jako potwierdzona strona');
  assert.equal(summary.emailsStored, 0);
  assert.ok(requested.includes('https://mirval.co.uk/contact'), 'podstrona kontaktowa sprawdzana tylko pod kątem numeru');

  const update = calls.find((c) => c.sql.startsWith('UPDATE companies SET enrichment_status'));
  assert.ok(update, 'stan kontaktowy zapisany');
  assert.ok(update.params.includes('probable'), 'status ręcznej weryfikacji');
  assert.ok(!update.params.some((p) => typeof p === 'string' && p.includes('mirval.co.uk')), 'brak zapisu WWW/domeny/e-maila');
  assert.ok(calls.some((c) => c.sql.includes('INSERT INTO company_websites')), 'kandydat zostaje w kolejce do przeglądu');
  assert.ok(!calls.some((c) => c.sql.includes('INSERT INTO company_emails')), 'brak e-maili z probable');
});

test('probable: dowody są zapisywane jako poprawny JSON w company_websites.evidence', async () => {
  const company = {
    id: '55555555-5555-4555-8555-555555555555',
    name: 'VARNOCK GROUP LTD',
    city: 'Aviemore',
    company_number: 'SC900003',
    postcode: 'PH22 1ST',
    website: null,
    domain: null,
    email: null,
    enrichment_attempts: 0,
  };
  const { pool, calls } = fakePool(company);
  const { fetcher } = siteFetcher('https://mirval.co.uk/', VARNOCK_HOME, VARNOCK_CONTACT);
  await runEnrichmentBatch({ pool, fetcher, search: singleResultSearch('https://mirval.co.uk/'), checkMx: async () => 'ok' }, 1);

  const insert = calls.find((c) => c.sql.includes('INSERT INTO company_websites'));
  assert.ok(insert, 'kandydat zapisany');
  assert.equal(insert.params[0], company.id);
  assert.equal(insert.params[1], 'https://mirval.co.uk/');
  assert.equal(insert.params[4], 'probable');
  assert.equal(typeof insert.params[5], 'string', 'evidence przekazane jako tekst JSON');
  assert.deepEqual(JSON.parse(insert.params[5] as string), {
    companyNumberOnPage: false,
    numberNearName: false,
    nameOnPage: true,
    postcodeOnPage: true,
    checkedPages: ['https://mirval.co.uk/', 'https://mirval.co.uk/contact'],
  });
});

test('podobne nazwy: strona bez wspólnej frazy nazwy nie jest nawet kandydatem na właściciela', async () => {
  const company = {
    id: '44444444-4444-4444-8444-444444444444',
    name: 'C & K CLEANING LTD',
    city: 'Glasgow',
    company_number: 'SC900004',
    postcode: 'G75 8TF',
    website: null,
    domain: null,
    email: null,
    enrichment_attempts: 0,
  };
  const home = `<html><body><h1>C &amp; K Commercial Services</h1><p>Unit 2, Glasgow G75 8TF</p></body></html>`;
  const { pool, calls } = fakePool(company);
  const { fetcher } = siteFetcher('https://vexval.fictional/', home, '');
  const summary = await runEnrichmentBatch(
    { pool, fetcher, search: singleResultSearch('https://vexval.fictional/'), checkMx: async () => 'ok' },
    1,
  );
  assert.equal(summary.websitesConfirmed, 0);
  assert.ok(!calls.some((c) => c.sql.includes('INSERT INTO company_websites')), 'brak kandydata');
  const update = calls.find((c) => c.sql.startsWith('UPDATE companies SET enrichment_status'));
  assert.ok(update?.params.includes('not_found'));
});

test('podobna nazwa z numerem innej firmy nie zostaje potwierdzona przez nazwę i kod pocztowy', async () => {
  const company = {
    id: '55555555-5555-4555-8555-555555555555',
    name: 'ROSVAL PERTH LIMITED',
    city: 'Dundee',
    company_number: 'SC900005',
    postcode: 'DD1 5RR',
    website: null,
    domain: null,
    email: null,
    enrichment_attempts: 0,
  };
  const home = `<html><body><h1>rosval Perth</h1><p>Dundee DD1 5RR</p><p>Our sister company SC900006</p></body></html>`;
  const { pool, calls } = fakePool(company);
  const { fetcher, requested } = siteFetcher('https://rosval.fictional/', home, '');
  const summary = await runEnrichmentBatch(
    { pool, fetcher, search: singleResultSearch('https://rosval.fictional/'), checkMx: async () => 'ok' },
    1,
  );
  assert.equal(summary.websitesConfirmed, 0, 'numer obcej spółki nie potwierdza strony');
  assert.ok(!calls.some((c) => c.sql.includes('INSERT INTO company_emails')));
});
