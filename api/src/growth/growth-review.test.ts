import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { BraveSearchProvider } from '../enrichment/brave-search.js';
import { pageText } from '../enrichment/website-match.js';
import { normalizeChNumber, scanChNumber } from './company-number.js';
import { postcodePattern, scoreEvidence, type ScoringCompany } from './evidence-scorer.js';
import { upsertFinding } from './findings-store.js';
import { buildIdentityReport } from './identity.js';
import { PgSearchUsageLedger } from './search-usage-ledger.js';
import { hostOf, resolveSite, type ResolverDeps, type ResolvedFinding } from './site-resolver.js';

/**
 * Growth v2.3: testy z przeglądu kodu (10.12.2026). Każdy przypadek opisuje ryzyko fałszywego dopasowania,
 * duplikatu albo przekroczenia limitu. Testy integracyjne działają tylko na bazie mala_test*.
 */

const html = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
const score = (company: ScoringCompany, domain: string, pages: { url: string; html: string }[], source: 'brave' | 'domain_guess' | 'known' = 'brave') =>
  scoreEvidence({ company, domain, pages, source });

const ZONE: ScoringCompany = { name: 'ROSMIR LIMITED', companyNumber: 'SC900018', postcode: 'EH5 1HD', city: 'Edinburgh', addressLine: '211 Granton Road' };
const GLASGOW: ScoringCompany = { name: 'TREYMIR LIMITED', companyNumber: 'SC900015', postcode: 'G1 1AA', city: 'Glasgow' };

// ---------- podobne nazwy różnych firm ----------

test('podobna nazwa: „obermir” nie jest nazwą „rosmir” (granica słowa)', () => {
  const result = score(ZONE, 'obermir.fictional', [{ url: 'https://obermir.fictional/', html: html('<h1>obermir</h1><p>Leeds LS1 4AP</p>') }]);
  assert.equal(result.nameEvidence, null);
  assert.equal(result.category, 'REJECT');
});

test('podobna nazwa z dodatkiem i obcym numerem („rosmir & Planners”, SC900001) → REJECT', () => {
  const result = score(ZONE, 'quilmir.fictional', [
    { url: 'https://quilmir.fictional/', html: html('<h1>rosmir &amp; Planners Ltd</h1><p>Registered in Scotland No SC900001.</p>') },
  ]);
  assert.ok(result.blockers.includes('foreign_registration_number'));
  assert.equal(result.category, 'REJECT');
});

test('ta sama nazwa, inne miasto, bez numeru: najwyżej PROBABLE (decyzja człowieka), nigdy CONFIRMED', () => {
  const result = score(ZONE, 'sparmir.fictional', [{ url: 'https://sparmir.fictional/', html: html('<h1>rosmir</h1><p>12 High Street, Bristol BS1 4DJ</p>') }], 'domain_guess');
  assert.notEqual(result.category, 'CONFIRMED');
});

// ---------- identyczny postcode wielu firm / granice kodu pocztowego ----------

test('postcode jako cały token: G1 1AA nie pasuje do SG1 1AA ani E1 6AN do SE1 6AN (regresja)', () => {
  const g1 = postcodePattern('G1 1AA')!;
  assert.ok(g1.test(pageText('<p>Glasgow G1 1AA</p>')));
  assert.ok(g1.test(pageText('<p>Glasgow G11AA</p>')));
  assert.ok(!g1.test(pageText('<p>Stevenage SG1 1AA</p>')));
  assert.ok(!g1.test(pageText('<p>Stevenage SG11AA</p>')));
  assert.ok(!postcodePattern('E1 6AN')!.test(pageText('<p>London SE1 6AN</p>')));
  assert.ok(!postcodePattern('EH3 6BG')!.test(pageText('<p>EH3 6BGX</p>')));
  assert.equal(postcodePattern('not a postcode'), null);
  assert.equal(postcodePattern(null), null);
});

test('scorer nie daje punktów za cudzy postcode z dłuższym prefiksem (SG1 1AA przy G1 1AA)', () => {
  const result = score(GLASGOW, 'treymir.fictional', [{ url: 'https://treymir.fictional/', html: html('<h1>treymir</h1><p>Unit 4, Stevenage SG1 1AA</p>') }]);
  assert.ok(!result.signals.some((s) => s.code === 'postcode_full'), JSON.stringify(result.signals));
});

test('wiele firm pod tym samym adresem biura: sam adres + postcode bez nazwy → REJECT', () => {
  const pages = [{ url: 'https://ulmmir.fictional/', html: html('<h1>ulmmir</h1><p>211 Granton Road, Edinburgh EH5 1HD. We host 400 companies.</p>') }];
  const result = score(ZONE, 'ulmmir.fictional', pages);
  assert.ok(result.signals.some((s) => s.code === 'postcode_full'));
  assert.equal(result.category, 'REJECT');
});

// ---------- formaty numerów Companies House ----------

const scanKinds = (page: string, number: string) =>
  scanChNumber(pageText(`<p>${page}</p>`), normalizeChNumber(number)!).occurrences.map((o) => o.kind);

test('formaty numeru CH: prefiks z separatorem, bez prefiksu w kontekście, w dłuższej liczbie, w telefonie', () => {
  assert.deepEqual(scanKinds('Company No: SC-900012', 'SC900012'), ['prefixed']);
  assert.deepEqual(scanKinds('company number sc900012', 'SC900012'), ['prefixed']);
  assert.deepEqual(scanKinds('Registered in Scotland. Company number 900012', 'SC900012'), ['bare_registered']);
  assert.deepEqual(scanKinds('Company number 900012', 'SC900012'), ['bare_context'], 'bez jurysdykcji to nie dowód twardy');
  assert.deepEqual(scanKinds('Registered in England and Wales No 900012', 'SC900012'), [], 'sprzeczna jurysdykcja');
  assert.deepEqual(scanKinds('Registered in Scotland No 1409470', 'SC900012'), [], 'dłuższa liczba to inny numer');
  assert.deepEqual(scanKinds('Call 0131 900012 today', 'SC900012'), [], 'telefon bez kontekstu rejestrowego');
  assert.deepEqual(scanKinds('Registered in England and Wales. Company No. 01234567', '1234567'), ['bare_registered']);
  assert.deepEqual(scanKinds('Company No. 1234567', '01234567'), ['bare_context']);
});

test('numer z prefiksem, ale nazwa tylko jako rdzeń: nie CONFIRMED (numer bez nazwy nie wystarcza)', () => {
  const result = score(ZONE, 'vornmir.fictional', [{ url: 'https://vornmir.fictional/', html: html('<p>Registered in Scotland SC900018</p>') }]);
  assert.notEqual(result.category, 'CONFIRMED');
});

// ---------- domeny skrótowe, błędne, e-mail w domenie ----------

test('domena skrótowa bez nazwy na stronie: najwyżej REVIEW', () => {
  const company: ScoringCompany = { name: 'DUNDEE CARE COMPANY INTERNATIONAL LIMITED', companyNumber: 'SC900025', postcode: 'DD1 1AA', city: 'Dundee' };
  const result = score(company, 'brental.fictional', [{ url: 'https://brental.fictional/', html: html('<h1>DCCI</h1><p>Dundee consultants</p>') }], 'domain_guess');
  assert.ok(result.category === 'REVIEW' || result.category === 'REJECT', result.category);
});

test('e-mail w innej domenie z tym samym początkiem (user50@vexmir.fictional przy qras.com) nie daje punktu (regresja)', () => {
  const company: ScoringCompany = { name: 'QUILL ROWAN ARCHITECTS STUDIOS LTD', companyNumber: 'SC900019', postcode: 'EH6 6QU', city: 'Edinburgh' };
  const other = score(company, 'qras.com', [{ url: 'https://qras.com/', html: html('<p>mail <a href="mailto:info@vexmir.fictional">info@vexmir.fictional</a></p>') }]);
  assert.ok(!other.signals.some((s) => s.code === 'email_on_domain'));
  const own = score(company, 'qras.com', [{ url: 'https://qras.com/', html: html('<p>Write to studio@qras.com.</p>') }]);
  assert.ok(own.signals.some((s) => s.code === 'email_on_domain'), 'kropka na końcu zdania nadal pasuje');
});

test('błędne adresy są pomijane bez wyjątku: javascript:, mailto:, ftp:, śmieci', async () => {
  for (const raw of ['javascript:alert(1)', 'mailto:user19@treybren.fictional', 'ftp://files.example.com', 'http://', '']) assert.equal(hostOf(raw), null, raw);
  const calls: string[] = [];
  const result = await resolveSite(
    { company: ZONE, subjectId: 's', knownUrls: ['javascript:alert(1)', 'mailto:x@y.z', ''], allowPaidSearch: false },
    { fetchPages: async (home) => { calls.push(home); return []; } },
  );
  assert.deepEqual(calls, []);
  assert.equal(result.best, null);
});

// ---------- przekierowania i zaparkowane domeny ----------

type Site = { url: string; html: string }[];
function redirectingWeb(sites: Record<string, Site>, dns: string[]): ResolverDeps {
  return {
    fetchPages: async (home) => sites[hostOf(home) ?? ''] ?? [],
    hasDns: async (host) => dns.includes(host),
  };
}

const QRAS: ScoringCompany = { name: 'QUILL ROWAN ARCHITECTS STUDIOS LTD', companyNumber: 'SC900019', postcode: 'EH6 6QU', city: 'Edinburgh' };
const GRAS_HOME = html('<h1>Quill Rowan Architects Studios</h1><p>Edinburgh EH6 6QU</p><p>studio@qras.com</p>');

test('przekierowanie quillrowan.com → qras.com: finding ma domenę docelową; dwa warianty = jeden finding (regresja)', async () => {
  const deps = redirectingWeb(
    {
      'quillrowan.com': [{ url: 'https://qras.com/', html: GRAS_HOME }],
      'qras.com': [{ url: 'https://qras.com/', html: GRAS_HOME }],
    },
    ['quillrowan.com', 'qras.com'],
  );
  const result = await resolveSite({ company: QRAS, subjectId: 'g', knownUrls: [], allowPaidSearch: false }, deps);
  assert.deepEqual(result.findings.map((f) => f.domain), ['qras.com']);
  assert.ok(result.best?.evidence.signals.some((s) => s.code === 'email_on_domain'), 'e-mail liczony względem domeny docelowej');
  assert.ok(!result.best?.evidence.signals.some((s) => s.code === 'domain_matches_name'), 'brak punktów za nazwę domeny źródłowej');
});

test('przekierowanie na serwis-katalog (blokowany host) → REJECT, nie CONFIRMED', async () => {
  const deps = redirectingWeb({ 'rosmir.com': [{ url: 'https://www.facebook.com/rosmir', html: html('<h1>rosmir</h1><p>SC900018 EH5 1HD</p>') }] }, ['rosmir.com']);
  const result = await resolveSite({ company: ZONE, subjectId: 'z', knownUrls: ['https://rosmir.com/'], allowPaidSearch: false }, deps);
  assert.equal(result.best?.evidence.category, 'REJECT');
});

test('przekierowanie na sprzedaż domeny (zaparkowana) → REJECT', async () => {
  const deps = redirectingWeb({ 'rosmir.com': [{ url: 'https://www.hugedomains.com/domain_profile.cfm?d=rosmir', html: html('<h1>rosmir.com</h1><p>Buy this domain</p>') }] }, ['rosmir.com']);
  const result = await resolveSite({ company: ZONE, subjectId: 'z', knownUrls: [], allowPaidSearch: false }, deps);
  assert.equal(result.best?.evidence.category, 'REJECT');
});

test('zapisywany URL to znana podstrona z dowodem, nie strona główna (ścieżka nie ginie, regresja)', async () => {
  const deps: ResolverDeps = {
    fetchPages: async (_home, extraPaths) => [
      { url: 'https://rosmir.com/', html: html('<h1>rosmir</h1>') },
      ...(extraPaths.includes('/practice-details') ? [{ url: 'https://rosmir.com/practice-details', html: html('<p>rosmir Limited. Registered in Scotland SC900018. EH5 1HD</p>') }] : []),
    ],
  };
  const result = await resolveSite({ company: ZONE, subjectId: 'z', knownUrls: ['https://rosmir.com/practice-details'], allowPaidSearch: false }, deps);
  assert.equal(result.best?.evidence.category, 'CONFIRMED');
  assert.equal(result.best?.url, 'https://rosmir.com/practice-details');
});

// ---------- kandydat już istniejący jako firma, candidate_id vs companies.id ----------

test('kandydat bez promocji, ale vornvex z tym samym numerem już jest w companies: etykieta candidate_matches_company', () => {
  const report = buildIdentityReport({
    companies: [{ id: 'co-1', name: 'rosmir', company_number: 'SC900018', domain: 'rosmir.com' }],
    candidates: [{ id: 'cand-1', name: 'ROSMIR LIMITED', company_number: 'sc 900018', promoted_company_id: null, status: 'unconfirmed_site' }],
    tidyrowFirms: [{ firm_id: 'cand-1', company_name: 'rosmir', website: 'https://rosmir.com', origin: 'linkaro' }],
  });
  assert.deepEqual(report.tidyrow[0], { firmId: 'cand-1', kind: 'candidate_matches_company', candidateId: 'cand-1', companyId: 'co-1' });
  assert.equal(report.duplicateRisks.length, 1);
  assert.equal(report.proposals.length, 0, 'ta sama tożsamość – brak propozycji domenowej');
});

test('kilku kandydatów z tą samą domeną, różne numery CH: osobne tożsamości, brak scalenia', () => {
  const report = buildIdentityReport({
    companies: [
      { id: 'co-a', name: 'A Ltd', company_number: 'SC900024', domain: 'valtal.fictional' },
      { id: 'co-b', name: 'B Ltd', company_number: 'SC900026', domain: 'valtal.fictional' },
    ],
    candidates: [],
    tidyrowFirms: [],
  });
  const idsA = report.identities.find((i) => i.companyIds.includes('co-a'))!;
  assert.ok(!idsA.companyIds.includes('co-b'));
  assert.equal(report.proposals.filter((p) => p.reason === 'domain_only').length, 1);
});

// ---------- Brave: restart przy rezerwacji (bez bazy) ----------

test('restart przy rezerwacji: rezerwacja bez wyniku (proces padł) nadal liczy się do limitu po restarcie', async () => {
  const rows: string[] = [];
  const ledger = {
    monthUsed: async () => rows.length,
    reserve: async () => { rows.push('reserved'); return { id: String(rows.length), usedAfter: rows.length }; },
    finish: async () => undefined,
  };
  const neverAnswers = (async () => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
  const first = new BraveSearchProvider({ apiKey: 'k', ledger, monthlyLimit: 1, fetchImpl: neverAnswers, timeoutMs: 50 });
  await first.beginBatch();
  void first.search('q', 5).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 10));
  // „Restart”: nowa instancja, ten sam trwały licznik.
  const second = new BraveSearchProvider({ apiKey: 'k', ledger, monthlyLimit: 1, fetchImpl: neverAnswers });
  await assert.rejects(() => second.beginBatch(), /limit/i);
});

// ---------- integracja z PostgreSQL (tylko mala_test*) ----------

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

const fakeFinding = (domain: string, category: 'CONFIRMED' | 'PROBABLE' = 'PROBABLE'): ResolvedFinding => ({
  url: `https://${domain}/`,
  domain,
  source: 'domain_guess',
  evidence: { category, score: 50, signals: [], nameEvidence: 'full', hardEvidence: [], blockers: [], rejectReason: null, version: 'test' },
});

integration('PostgreSQL: równoległy zapis tego samego findingu (dwa enrichmenty) daje jeden wiersz, bez błędu', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 6 });
  const domain = `parallel-${Date.now()}.cortal.fictional`;
  try {
    const cand = (await pool.query<{ id: string }>(`SELECT id FROM discovery_candidates ORDER BY created_at OFFSET 20 LIMIT 1`)).rows[0]!;
    await Promise.all(Array.from({ length: 8 }, () => upsertFinding(pool, { candidateId: cand.id }, fakeFinding(domain))));
    const rows = (await pool.query(`SELECT count(*)::int AS n FROM candidate_site_findings WHERE domain = $1`, [domain])).rows[0];
    assert.equal(rows.n, 1);
  } finally {
    await pool.query(`DELETE FROM candidate_site_findings WHERE domain = $1`, [domain]).catch(() => undefined);
    await pool.end();
  }
});

integration('PostgreSQL: dwóch kandydatów z tą samą domeną = dwa osobne findingi (bez nadpisania cudzego)', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const domain = `shared-${Date.now()}.cortal.fictional`;
  try {
    const cands = (await pool.query<{ id: string }>(`SELECT id FROM discovery_candidates ORDER BY created_at OFFSET 21 LIMIT 2`)).rows;
    for (const cand of cands) await upsertFinding(pool, { candidateId: cand.id }, fakeFinding(domain));
    await upsertFinding(pool, { candidateId: cands[0]!.id }, fakeFinding(domain, 'CONFIRMED'));
    const rows = (await pool.query<{ candidate_id: string; level: string }>(`SELECT candidate_id, level FROM candidate_site_findings WHERE domain = $1 ORDER BY level`, [domain])).rows;
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.level).sort(), ['confirmed', 'probable']);
  } finally {
    await pool.query(`DELETE FROM candidate_site_findings WHERE domain = $1`, [domain]).catch(() => undefined);
    await pool.end();
  }
});

integration('PostgreSQL: licznik Brave przypisuje subjectId do właściwej tabeli (candidate_id vs companies.id)', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const month = `2096-${String(1 + (Date.now() % 12)).padStart(2, '0')}`;
  try {
    const cand = (await pool.query<{ id: string }>(`SELECT id FROM discovery_candidates ORDER BY created_at OFFSET 23 LIMIT 1`)).rows[0]!;
    const company = (await pool.query<{ id: string }>(`SELECT id FROM companies ORDER BY created_at LIMIT 1`)).rows[0]!;
    const ledger = new PgSearchUsageLedger(pool);
    const a = (await ledger.reserve('brave', month, 10, 'a', { subjectId: cand.id, kind: 'site_search' }))!;
    const b = (await ledger.reserve('brave', month, 10, 'b', { subjectId: company.id, kind: 'email_fallback' }))!;
    const rows = new Map((await pool.query<{ id: string; candidate_id: string | null; company_id: string | null }>(`SELECT id::text, candidate_id, company_id FROM search_usage WHERE usage_month = $1`, [month])).rows.map((r) => [r.id, r]));
    assert.deepEqual([rows.get(a.id)?.candidate_id, rows.get(a.id)?.company_id], [cand.id, null]);
    assert.deepEqual([rows.get(b.id)?.candidate_id, rows.get(b.id)?.company_id], [null, company.id]);
  } finally {
    await pool.query(`DELETE FROM search_usage WHERE usage_month = $1`, [month]).catch(() => undefined);
    await pool.end();
  }
});

integration('PostgreSQL: restart przy rezerwacji – niezakończona rezerwacja liczy się do limitu w nowym procesie', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const month = `2095-${String(1 + (Date.now() % 12)).padStart(2, '0')}`;
  try {
    await new PgSearchUsageLedger(pool).reserve('brave', month, 1, 'crash', { kind: 'site_search' });
    // Proces „padł” przed finish(); nowy obiekt licznika = restart API.
    const restarted = new PgSearchUsageLedger(pool);
    assert.equal(await restarted.monthUsed('brave', month), 1);
    assert.equal(await restarted.reserve('brave', month, 1, 'next', {}), null);
    const unfinished = (await pool.query(`SELECT unfinished::int FROM search_usage_monthly WHERE provider = 'brave' AND usage_month = $1`, [month])).rows[0];
    assert.equal(unfinished.unfinished, 1);
  } finally {
    await pool.query(`DELETE FROM search_usage WHERE usage_month = $1`, [month]).catch(() => undefined);
    await pool.end();
  }
});

integration('PostgreSQL: migracje 018–020 uruchomione dwukrotnie w jednej transakcji nie zgłaszają błędu i nie zmieniają danych', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  const dir = path.resolve(process.cwd(), '..', 'db', 'migrations');
  try {
    await client.query('BEGIN');
    const before = (await client.query(`SELECT (SELECT count(*) FROM discovery_candidates)::int AS c, (SELECT count(*) FROM companies)::int AS f`)).rows[0];
    for (let run = 0; run < 2; run += 1) {
      for (const file of ['018_candidate_site_findings.sql', '019_search_usage_ledger.sql', '020_identity_registry.sql', '021_business_claims.sql']) {
        await client.query(await readFile(path.join(dir, file), 'utf8'));
      }
    }
    const after = (await client.query(`SELECT (SELECT count(*) FROM discovery_candidates)::int AS c, (SELECT count(*) FROM companies)::int AS f`)).rows[0];
    assert.deepEqual(after, before);

    // 021 (wstrzymana; tu tylko w wycofywanej transakcji): ograniczenia zgłoszeń.
    const company = (await client.query<{ id: string }>('SELECT id FROM companies ORDER BY id DESC LIMIT 1')).rows[0]!.id; // inne niż w claims-store.test
    const insert = (email: string) => client.query(
      `INSERT INTO business_claims (company_id, claimant_name, claimant_email, method) VALUES ($1, 'Jane Smith', $2, 'email_domain')`, [company, email],
    );
    const rejects = async (email: string, pattern: RegExp) => {
      await client.query('SAVEPOINT s');
      await assert.rejects(insert(email), pattern);
      await client.query('ROLLBACK TO SAVEPOINT s');
    };
    await rejects('not an email', /business_claims_claimant_email_check/);
    await insert('user46@talbren.fictional');
    await rejects('user57@talbren.fictional', /business_claims_one_active/);
    await client.query('SAVEPOINT s');
    await assert.rejects(client.query(`UPDATE business_claims SET status = 'approved' WHERE company_id = $1`, [company]), /business_claims_decision/);
    await client.query('ROLLBACK TO SAVEPOINT s');
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
