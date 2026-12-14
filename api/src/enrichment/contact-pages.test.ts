import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { runEnrichmentBatch } from './runner.js';
import type { FetchResult, PageFetcher } from './fetcher.js';
import type { WebSearchProvider } from './search.js';

const HOME_NO_NUMBER = `<html><body><h1>zanbren Ltd</h1><p>Office cleaning in Glasgow G1 1AA</p>
  <a href="/contact">Contact us</a></body></html>`;
const HOME_FOREIGN_CONTACT = `<html><body><h1>zanbren Ltd</h1><p>Office cleaning in Glasgow G1 1AA</p>
  <a href="https://evil.example/contact">Contact us</a></body></html>`;
const CONTACT_WITH_NUMBER = `<html><body><p>zanbren Ltd is registered in Scotland, company number SC900001.</p>
  <a href="mailto:info@zanbren.co.uk">info</a><p>sales@zanbren.co.uk</p>
  <p>Web design by user16@quilbren.fictional</p></body></html>`;
const CONTACT_WITHOUT_NUMBER = `<html><body><p>Call us on 0141 000 0000</p></body></html>`;

const COMPANY = {
  id: '33333333-3333-4333-8333-333333333333',
  name: 'zanbren Ltd',
  city: 'Glasgow',
  company_number: 'SC900001',
  postcode: 'G11AA',
  website: null,
  domain: null,
  email: null,
  enrichment_attempts: 0,
};

interface Recorded {
  sql: string;
  params: unknown[];
}

/** Fałszywy klient pg: zwraca wiersz firmy z kolejki i rejestruje wszystkie zapytania. */
function fakePool(company: Record<string, unknown>): { pool: pg.Pool; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const handle = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('UPDATE companies') && sql.includes('SKIP LOCKED')) return { rows: [company], rowCount: 1 };
    if (sql.includes('count(*)')) return { rows: [{ n: 0 }], rowCount: 1 };
    if (sql.includes('FOR UPDATE')) return { rows: [{ website: null, domain: null, email: null }], rowCount: 1 };
    if (sql.includes('INSERT INTO company_emails')) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const client = { query: handle, release: () => undefined };
  return { pool: { query: handle, connect: async () => client } as unknown as pg.Pool, calls };
}

/** Pobieranie z mapy adres → HTML; każde żądanie jest zapamiętane, nieznane adresy zwracają błąd. */
function fetcherFor(pages: Record<string, string>): { fetcher: PageFetcher; requested: string[] } {
  const requested: string[] = [];
  const fetcher: PageFetcher = {
    async fetchHtml(url: URL): Promise<FetchResult> {
      requested.push(url.href);
      const html = pages[url.href];
      return html === undefined ? { ok: false, reason: 'status' } : { ok: true, url, html };
    },
  };
  return { fetcher, requested };
}

test('numer rejestrowy tylko na podstronie kontaktowej potwierdza stronę i zapisuje e-maile tej domeny', async () => {
  const { fetcher } = fetcherFor({
    'https://zanbren.co.uk/': HOME_NO_NUMBER,
    'https://zanbren.co.uk/contact': CONTACT_WITH_NUMBER,
  });
  const { pool, calls } = fakePool(COMPANY);
  const search = { code: 'brave', halted: false, beginBatch: async () => {}, search: async () => ['https://zanbren.co.uk/'] } as unknown as WebSearchProvider;

  const summary = await runEnrichmentBatch({ pool, fetcher, search, checkMx: async () => 'ok' }, 1);

  assert.equal(summary.websitesConfirmed, 1);
  assert.equal(summary.emailsStored, 2);
  const site = calls.find((c) => c.sql.includes('INSERT INTO company_websites'));
  assert.ok(site, 'strona zapisana jako dowód');
  assert.equal(site.params[4], 'confirmed');
  const evidence = JSON.parse(String(site.params[5])) as { checkedPages: string[]; numberNearName: boolean };
  assert.ok(evidence.checkedPages.includes('https://zanbren.co.uk/contact'), 'źródłem jest podstrona kontaktowa');
  assert.equal(evidence.numberNearName, true);
  const emails = calls
    .filter((c) => c.sql.includes('INSERT INTO company_emails'))
    .map((c) => c.params[1])
    .sort();
  assert.deepEqual(emails, ['info@zanbren.co.uk', 'sales@zanbren.co.uk'], 'adres innej domeny odrzucony');
});

test('nazwa i kod pocztowy bez numeru zostają „probable” i nie zapisują e-maili', async () => {
  const { fetcher } = fetcherFor({
    'https://zanbren.co.uk/': HOME_NO_NUMBER,
    'https://zanbren.co.uk/contact': CONTACT_WITHOUT_NUMBER,
  });
  const { pool, calls } = fakePool(COMPANY);

  const summary = await runEnrichmentBatch({ pool, fetcher, search: null, checkMx: async () => 'ok' }, 1);

  assert.equal(summary.websitesConfirmed, 0);
  assert.equal(summary.emailsStored, 0);
  const site = calls.find((c) => c.sql.includes('INSERT INTO company_websites'));
  assert.ok(site, 'kandydat trafia do przeglądu');
  assert.equal(site.params[4], 'probable');
  assert.equal(calls.filter((c) => c.sql.includes('INSERT INTO company_emails')).length, 0);
});

test('podstrona przekierowana z /contact na /contact/ pojawia się w checkedPages tylko raz', async () => {
  const requested: string[] = [];
  const fetcher: PageFetcher = {
    async fetchHtml(url: URL): Promise<FetchResult> {
      requested.push(url.href);
      if (url.pathname === '/contact' || url.pathname === '/contact/') {
        return { ok: true, url: new URL('https://zanbren.co.uk/contact/'), html: CONTACT_WITHOUT_NUMBER };
      }
      if (url.pathname === '/') return { ok: true, url, html: HOME_NO_NUMBER };
      return { ok: false, reason: 'status' };
    },
  };
  const { pool, calls } = fakePool(COMPANY);

  await runEnrichmentBatch({ pool, fetcher, search: null, checkMx: async () => 'ok' }, 1);

  const site = calls.find((c) => c.sql.includes('INSERT INTO company_websites'));
  assert.ok(site, 'kandydat zapisany');
  const evidence = JSON.parse(String(site.params[5])) as { checkedPages: string[] };
  assert.deepEqual(evidence.checkedPages, ['https://zanbren.co.uk/', 'https://zanbren.co.uk/contact/']);
});

test('link do kontaktu na obcej domenie nigdy nie jest pobierany', async () => {
  const { fetcher, requested } = fetcherFor({
    'https://zanbren.co.uk/': HOME_FOREIGN_CONTACT,
    'https://zanbren.co.uk/contact': CONTACT_WITHOUT_NUMBER,
  });
  const { pool } = fakePool(COMPANY);

  await runEnrichmentBatch({ pool, fetcher, search: null, checkMx: async () => 'ok' }, 1);

  assert.ok(requested.every((url) => !url.includes('evil.example')), 'żadne żądanie do obcej domeny');
});
