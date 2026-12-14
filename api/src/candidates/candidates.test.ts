import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { decidePromotion, type PromotionEmail } from './decision.js';
import { promoteCandidate, stageHits, type CandidateRow, type SiteProof } from './store.js';
import { CANDIDATE_CLAIM_SQL, CANDIDATE_PENDING_SQL, runCandidateBatch, type ClaimedCandidate } from '../enrichment/candidate-runner.js';
import { fetcherFor } from '../enrichment/test-fakes.js';
import type { FetchResult, PageFetcher } from '../enrichment/fetcher.js';
import { candidateHosts } from '../enrichment/website-match.js';
import type { WebSearchProvider } from '../enrichment/search.js';
import type { SearchHit } from '../discovery/sources.js';

interface Recorded {
  sql: string;
  params: unknown[];
}

interface FakeOptions {
  duplicate?: boolean;
  slotAvailable?: boolean;
  staged?: boolean;
  /** Zapytania zawierające ten fragment rzucają błąd (symulacja awarii w trakcie promocji). */
  failOn?: string;
}

/** Fałszywy pool/klient pg: odpowiada na zapytania, o które chodzi w testach, i rejestruje wszystkie. */
function fakeDb(options: FakeOptions = {}) {
  const calls: Recorded[] = [];
  const handle = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (options.failOn && sql.includes(options.failOn)) throw new Error('symulowany błąd bazy');
    if (sql.includes('SELECT id, company_number')) {
      return options.duplicate
        ? { rows: [{ id: 'dup-1', company_number: '01234567', email: null, domain: null, name_norm: 'acme', postcode_outward: 'EH1' }], rowCount: 1 }
        : { rows: [], rowCount: 0 };
    }
    if (sql.includes('UPDATE discovery_jobs')) return { rows: [{ id: 'job-1' }], rowCount: options.slotAvailable === false ? 0 : 1 };
    if (sql.includes('INSERT INTO companies')) return { rows: [{ id: 'company-1' }], rowCount: 1 };
    if (sql.includes('SELECT id FROM companies')) return { rows: [{ id: 'company-1' }], rowCount: 1 };
    if (sql.includes('INSERT INTO discovery_candidates')) {
      const staged = options.staged !== false;
      return { rows: staged ? [{ id: 'cand-new' }] : [], rowCount: staged ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  };
  const client = { query: handle, release: () => undefined };
  const pool = { query: handle, connect: async () => client };
  return { pool: pool as unknown as pg.Pool, client: client as unknown as pg.PoolClient, calls };
}

const CANDIDATE: CandidateRow = {
  id: 'cand-1',
  job_id: 'job-1',
  source_code: 'companies_house',
  source_ref: '01234567',
  name: 'ACME LTD',
  name_norm: 'acme',
  company_number: '01234567',
  postcode: 'EH1 1AA',
  city: 'Edinburgh',
  sic_codes: null,
  source_url: null,
  retrieved_at: new Date('2026-12-07T10:00:00Z'),
};

const SITE: SiteProof = {
  url: 'https://acme.example/',
  domain: 'acme.example',
  method: 'domain_guess',
  evidence: {},
  checkedPages: ['https://acme.example/'],
};

const EMAIL: PromotionEmail = {
  email: 'info@acme.example',
  sourcePageUrl: 'https://acme.example/contact',
  kind: 'generic',
  mxStatus: 'ok',
};

function hit(companyNumber: string, companyName: string): SearchHit {
  return {
    companyNumber,
    companyName,
    postcode: 'EH1 1AA',
    locality: 'Edinburgh',
    region: 'Scotland',
    country: 'Scotland',
    sicCodes: ['62012'],
    sourceUrl: `https://find-and-update.company-information.service.gov.uk/company/${companyNumber}`,
  };
}

const JOB = { id: 'job-1', source_code: 'companies_house', target_count: 10 };

test('decision: brak strony → no_site', () => {
  assert.deepEqual(decidePromotion({ site: null, emails: [EMAIL] }), { action: 'skip', reason: 'no_site' });
});

test('decision: strona niepotwierdzona (probable) → unconfirmed_site, nawet z e-mailem', () => {
  const decision = decidePromotion({ site: { level: 'probable', domain: 'acme.example' }, emails: [EMAIL] });
  assert.deepEqual(decision, { action: 'skip', reason: 'unconfirmed_site' });
});

test('decision: brak e-maila → no_email', () => {
  assert.deepEqual(decidePromotion({ site: { level: 'confirmed', domain: 'acme.example' }, emails: [] }), {
    action: 'skip',
    reason: 'no_email',
  });
});

test('decision: e-mail z obcej domeny albo bez MX nie wystarcza → no_email', () => {
  const foreign: PromotionEmail = { ...EMAIL, email: 'info@other.example' };
  const noMx: PromotionEmail = { ...EMAIL, mxStatus: 'missing' };
  assert.equal(decidePromotion({ site: { level: 'confirmed', domain: 'acme.example' }, emails: [foreign, noMx] }).action, 'skip');
});

test('decision: potwierdzona strona + e-mail z jej domeny z MX → promote', () => {
  assert.deepEqual(decidePromotion({ site: { level: 'confirmed', domain: 'acme.example' }, emails: [EMAIL] }), {
    action: 'promote',
    email: EMAIL,
  });
});

test('stageHits zapisuje tylko do poczekalni i nigdy do companies', async () => {
  const db = fakeDb();
  const hits = [hit('00000001', 'ONE LTD'), hit('00000002', 'TWO LTD')];
  await stageHits(db.client, JOB, hits, new Date(), 10, () => true);
  assert.ok(db.calls.some((call) => call.sql.includes('INSERT INTO discovery_candidates')));
  assert.ok(!db.calls.some((call) => /INSERT INTO companies/.test(call.sql)), 'discovery nie może wstawiać do companies');
});

test('stageHits zatrzymuje się na limicie nowych kandydatów i nie przetwarza reszty', async () => {
  const db = fakeDb();
  const hits = [hit('00000001', 'ONE LTD'), hit('00000002', 'TWO LTD'), hit('00000003', 'THREE LTD')];
  const counts = await stageHits(db.client, JOB, hits, new Date(), 2, () => true);
  assert.deepEqual(counts, { processed: 2, staged: 2, existing: 0, filtered: 0 });
});

test('stageHits liczy filtrowane regionem i istniejące firmy (NOT EXISTS po numerze CH)', async () => {
  const db = fakeDb({ staged: false });
  const hits = [hit('00000001', 'ONE LTD'), hit('00000002', 'TWO LTD')];
  const counts = await stageHits(db.client, JOB, hits, new Date(), 10, (candidate) => candidate.companyNumber !== '00000002');
  assert.deepEqual(counts, { processed: 2, staged: 0, existing: 1, filtered: 1 });
  const insert = db.calls.find((call) => call.sql.includes('INSERT INTO discovery_candidates'));
  assert.ok(insert?.sql.includes('NOT EXISTS (SELECT 1 FROM companies'));
});

test('promocja: duplikat (ten sam numer CH) → status duplicate, bez wstawienia do companies', async () => {
  const db = fakeDb({ duplicate: true });
  const outcome = await promoteCandidate(db.pool, CANDIDATE, SITE, EMAIL, new Date());
  assert.deepEqual(outcome, { outcome: 'duplicate', duplicateOf: 'dup-1', reason: 'company_number' });
  assert.ok(!db.calls.some((call) => /INSERT INTO companies/.test(call.sql)));
  const status = db.calls.find((call) => call.sql.includes('UPDATE discovery_candidates SET status'));
  assert.equal(status?.params[1], 'duplicate');
});

test('promocja: cel zlecenia osiągnięty → not_needed, bez wstawienia do companies', async () => {
  const db = fakeDb({ slotAvailable: false });
  const outcome = await promoteCandidate(db.pool, CANDIDATE, SITE, EMAIL, new Date());
  assert.deepEqual(outcome, { outcome: 'not_needed' });
  assert.ok(!db.calls.some((call) => /INSERT INTO companies/.test(call.sql)));
});

test('promocja: potwierdzona strona + zweryfikowany e-mail + brak duplikatu → promoted (companies, e-mail, status)', async () => {
  const db = fakeDb();
  const outcome = await promoteCandidate(db.pool, CANDIDATE, SITE, EMAIL, new Date());
  assert.deepEqual(outcome, { outcome: 'promoted', companyId: 'company-1' });
  assert.ok(db.calls.some((call) => /INSERT INTO companies/.test(call.sql)));
  assert.ok(db.calls.some((call) => call.sql.includes('INSERT INTO company_emails')));
  assert.ok(db.calls.some((call) => call.sql.includes("status = 'promoted'")));
  assert.ok(db.calls.some((call) => call.sql === 'COMMIT'));
});

test('runner kandydatów: brak strony oficjalnej → no_site, bez wstawienia do companies', async () => {
  const db = fakeDb();
  const candidate: ClaimedCandidate = { ...CANDIDATE, enrichment_attempts: 1 };
  const claimingPool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql === CANDIDATE_CLAIM_SQL) return { rows: [candidate], rowCount: 1 };
      if (sql === CANDIDATE_PENDING_SQL) return { rows: [{ n: 0 }], rowCount: 1 };
      return db.pool.query(sql, params);
    },
    connect: db.pool.connect,
  } as unknown as pg.Pool;
  const { fetcher } = fetcherFor({});

  const summary = await runCandidateBatch({ pool: claimingPool, fetcher, search: null, checkMx: async () => 'ok' }, 1);

  assert.deepEqual(summary, { claimed: 1, sitesConfirmed: 0, promoted: 0, failed: 0, hasMore: false });
  assert.ok(!db.calls.some((call) => /INSERT INTO companies/.test(call.sql)));
  const status = db.calls.find((call) => call.sql.includes('UPDATE discovery_candidates SET status'));
  assert.equal(status?.params[1], 'no_site');
});

/** Strona firmy pod domeną, którą sam kod wyprowadza z nazwy (bez znajomości listy kandydatów). */
const NAME = 'ACME LTD';
const HOST = candidateHosts(NAME)[0] ?? 'acme.example';
const CONFIRMED_HOME = `<html><body><h1>ACME LTD</h1><p>ACME LTD, company number 01234567, EH1 1AA</p><a href="/contact">Contact</a></body></html>`;
const PROBABLE_HOME = `<html><body><h1>ACME LTD</h1><p>ACME LTD, EH1 1AA</p><a href="/contact">Contact</a></body></html>`;

function contactWithEmail(host: string): string {
  return `<html><body><a href="mailto:info@${host}">info</a></body></html>`;
}

/** Fetcher dla jednej domeny: strona główna i /contact; inne adresy nie istnieją. */
function siteOnlyAt(home: string, contact: string): PageFetcher {
  return {
    async fetchHtml(url: URL): Promise<FetchResult> {
      if (url.hostname !== HOST) return { ok: false, reason: 'status' };
      if (url.pathname === '/') return { ok: true, url, html: home };
      if (url.pathname === '/contact') return { ok: true, url, html: contact };
      return { ok: false, reason: 'status' };
    },
  };
}

function runnerPool(db: ReturnType<typeof fakeDb>, candidate: ClaimedCandidate): pg.Pool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql === CANDIDATE_CLAIM_SQL) return { rows: [candidate], rowCount: 1 };
      if (sql === CANDIDATE_PENDING_SQL) return { rows: [{ n: 0 }], rowCount: 1 };
      return db.pool.query(sql, params);
    },
    connect: db.pool.connect,
  } as unknown as pg.Pool;
}

const CLAIMED: ClaimedCandidate = { ...CANDIDATE, id: 'cand-int', enrichment_attempts: 1 };
const checkMxOk = async () => 'ok' as const;
/** Oficjalna strona pochodzi ze źródła (wyszukiwarka), a nie z domeny zgadniętej z nazwy; zgadnięta domena nie może dać „confirmed”. */
const searchOf = (url: string): WebSearchProvider =>
  ({ code: 'brave', halted: false, beginBatch: async () => {}, search: async () => [url] }) as unknown as WebSearchProvider;
const statusOf = (db: ReturnType<typeof fakeDb>) =>
  db.calls.find((call) => call.sql.includes('UPDATE discovery_candidates SET status'))?.params[1];

test('integracja: kandydat z CH + potwierdzona strona + e-mail z domeny + MX ok → promocja do companies i company_emails', async () => {
  const db = fakeDb();
  const summary = await runCandidateBatch(
    { pool: runnerPool(db, CLAIMED), fetcher: siteOnlyAt(CONFIRMED_HOME, contactWithEmail(HOST)), search: searchOf(`https://${HOST}/`), checkMx: checkMxOk },
    1,
  );
  assert.deepEqual(summary, { claimed: 1, sitesConfirmed: 1, promoted: 1, failed: 0, hasMore: false });
  assert.ok(db.calls.some((call) => /INSERT INTO companies/.test(call.sql)), 'vornvex trafia do companies');
  const email = db.calls.find((call) => call.sql.includes('INSERT INTO company_emails'));
  assert.ok(email?.params.includes(`info@${HOST}`), 'e-mail z domeny strony');
  assert.ok(db.calls.some((call) => call.sql === 'COMMIT'));
  assert.ok(db.calls.some((call) => call.sql.includes("status = 'promoted'")), 'status promoted w transakcji promocji');
});

test('integracja: brak e-maila na potwierdzonej stronie → brak promocji (no_email)', async () => {
  const db = fakeDb();
  const summary = await runCandidateBatch(
    { pool: runnerPool(db, CLAIMED), fetcher: siteOnlyAt(CONFIRMED_HOME, '<html><body>brak</body></html>'), search: searchOf(`https://${HOST}/`), checkMx: checkMxOk },
    1,
  );
  assert.equal(summary.promoted, 0);
  assert.equal(statusOf(db), 'no_email');
  assert.ok(!db.calls.some((call) => /INSERT INTO companies/.test(call.sql)));
});

test('integracja: strona niepotwierdzona (brak numeru) → brak promocji, e-mail do przeglądu (needs_review)', async () => {
  const db = fakeDb();
  const summary = await runCandidateBatch(
    { pool: runnerPool(db, CLAIMED), fetcher: siteOnlyAt(PROBABLE_HOME, contactWithEmail(HOST)), search: searchOf(`https://${HOST}/`), checkMx: checkMxOk },
    1,
  );
  assert.equal(summary.promoted, 0);
  // Bez potwierdzonej strony e-mail z wyszukiwania idzie do przeglądu, nie do companies.
  assert.equal(statusOf(db), 'needs_review');
  assert.ok(db.calls.some((call) => call.sql.includes('INSERT INTO email_review')), 'propozycja w email_review');
  assert.ok(!db.calls.some((call) => /INSERT INTO companies/.test(call.sql)));
});

test('integracja: duplikat (numer CH już w companies) → status duplicate, drugi wpis nie powstaje', async () => {
  const db = fakeDb({ duplicate: true });
  const summary = await runCandidateBatch(
    { pool: runnerPool(db, CLAIMED), fetcher: siteOnlyAt(CONFIRMED_HOME, contactWithEmail(HOST)), search: searchOf(`https://${HOST}/`), checkMx: checkMxOk },
    1,
  );
  assert.equal(summary.promoted, 0);
  assert.equal(statusOf(db), 'duplicate');
  assert.ok(!db.calls.some((call) => /INSERT INTO companies/.test(call.sql)));
  assert.ok(!db.calls.some((call) => call.sql.includes("status = 'promoted'")));
});


test('integracja: błąd w trakcie promocji → ROLLBACK, bez COMMIT i bez statusu promoted (brak częściowego zapisu)', async () => {
  const db = fakeDb({ failOn: 'INSERT INTO company_emails' });
  const summary = await runCandidateBatch(
    { pool: runnerPool(db, CLAIMED), fetcher: siteOnlyAt(CONFIRMED_HOME, contactWithEmail(HOST)), search: searchOf(`https://${HOST}/`), checkMx: checkMxOk },
    1,
  );
  assert.deepEqual(summary, { claimed: 1, sitesConfirmed: 0, promoted: 0, failed: 1, hasMore: false });
  assert.ok(db.calls.some((call) => call.sql === 'ROLLBACK'), 'transakcja wycofana');
  assert.ok(!db.calls.some((call) => call.sql === 'COMMIT'), 'nic nie zatwierdzone');
  assert.ok(!db.calls.some((call) => call.sql.includes("status = 'promoted'")));
  assert.ok(db.calls.some((call) => call.sql.includes('UPDATE discovery_candidates') && call.sql.includes('enrichment_next_at')), 'zaplanowane ponowienie');
});
