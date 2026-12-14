import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { resolveSite, hostOf, pathOf, type ResolverDeps } from './site-resolver.js';
import { upsertFinding, knownUrlsForCandidate } from './findings-store.js';
import { QRAS, NEIL_NISBET, PARKED, REIACH, type GoldenCase } from './fixtures.js';
import { EVIDENCE_PATHS } from './reevaluate.js';

/** Sieć udawana: strony z zestawu złotego pod DOKŁADNYMI adresami; zwracane są tylko ścieżki, o które poproszono. */
const STANDARD_PATHS = ['/', ...EVIDENCE_PATHS];
function fakeWeb(cases: GoldenCase[], extra: Record<string, string> = {}) {
  const sites = new Map<string, { url: string; html: string }[]>();
  for (const c of cases) sites.set(c.domain, c.pages);
  for (const [host, html] of Object.entries(extra)) sites.set(host, [{ url: `https://${host}/`, html }]);
  const log: string[] = [];
  const deps: ResolverDeps = {
    fetchPages: async (home, extraPaths) => {
      log.push(`fetch:${hostOf(home)}`);
      const wanted = new Set([...STANDARD_PATHS, ...extraPaths]);
      return (sites.get(hostOf(home) ?? '') ?? []).filter((page) => wanted.has(pathOf(page.url)));
    },
    hasDns: async (host) => {
      log.push(`dns:${host}`);
      return sites.has(host);
    },
  };
  return { deps, log };
}

test('kolejność: znany adres potwierdzony → brak OSM, DNS i Brave', async () => {
  const { deps, log } = fakeWeb([REIACH]);
  let searched = 0;
  const result = await resolveSite(
    { company: REIACH.company, subjectId: 'c1', knownUrls: ['https://www.treycor.fictional/information'], allowPaidSearch: true },
    { ...deps, osm: async () => { log.push('osm'); return []; }, search: async () => { searched += 1; return []; } },
  );
  assert.equal(result.best?.evidence.category, 'CONFIRMED');
  assert.equal(result.best?.source, 'known');
  assert.deepEqual(log, ['fetch:treycor.fictional']);
  assert.equal(searched, 0);
  assert.equal(result.paidSearches, 0);
});

test('ścieżka znanego adresu jest pobierana: dowód na niestandardowej ścieżce wymaga znanego adresu', async () => {
  // Dowód przeniesiony na ścieżkę spoza EVIDENCE_PATHS: sama strona główna go nie znajdzie.
  const moved: GoldenCase = { ...REIACH, pages: REIACH.pages.map((p) => ({ ...p, url: p.url.replace('/information', '/practice-details') })) };
  const { deps: movedDeps } = fakeWeb([moved]);
  const homeOnly = await resolveSite({ company: REIACH.company, subjectId: 'c1b', knownUrls: ['https://www.treycor.fictional/'], allowPaidSearch: false }, movedDeps);
  assert.notEqual(homeOnly.best?.evidence.category, 'CONFIRMED');
  const withKnownPath = await resolveSite({ company: REIACH.company, subjectId: 'c1b', knownUrls: ['https://www.treycor.fictional/practice-details'], allowPaidSearch: false }, movedDeps);
  assert.equal(withKnownPath.best?.evidence.category, 'CONFIRMED');
  // /information jest już podstroną dowodową: sama strona główna wystarcza.
  const { deps } = fakeWeb([REIACH]);
  const homeWithInformation = await resolveSite({ company: REIACH.company, subjectId: 'c1b', knownUrls: ['https://www.treycor.fictional/'], allowPaidSearch: false }, deps);
  assert.equal(homeWithInformation.best?.evidence.category, 'CONFIRMED');
  const withPath = await resolveSite({ company: REIACH.company, subjectId: 'c1b', knownUrls: ['https://www.treycor.fictional/', 'https://www.treycor.fictional/information'], allowPaidSearch: false }, deps);
  assert.equal(withPath.best?.evidence.category, 'CONFIRMED');
  assert.equal(withPath.findings.length, 1, 'jedna domena = jeden finding');
});

test('cormir: wariant domeny z nazwy (cormirtalmir.com) znaleziony bez Brave → PROBABLE, Brave pominięty', async () => {
  const { deps } = fakeWeb([NEIL_NISBET]);
  let searched = 0;
  const result = await resolveSite(
    { company: NEIL_NISBET.company, subjectId: 'c2', knownUrls: [], allowPaidSearch: true },
    { ...deps, search: async () => { searched += 1; return []; } },
  );
  assert.equal(result.best?.domain, 'cormirtalmir.com');
  assert.equal(result.best?.source, 'domain_guess');
  assert.equal(result.best?.evidence.category, 'PROBABLE');
  assert.equal(searched, 0);
  assert.ok(result.skipped.includes('brave:probable_found'));
});

test('QRAS: qras.com z akronimu znalezione przez DNS; wynik PROBABLE (akronim nie potwierdza)', async () => {
  const { deps } = fakeWeb([QRAS]);
  const result = await resolveSite({ company: QRAS.company, subjectId: 'c3', knownUrls: [], allowPaidSearch: false }, deps);
  assert.equal(result.best?.domain, 'qras.com');
  assert.equal(result.best?.evidence.category, 'PROBABLE');
});

test('domena zaparkowana jest zapisana jako REJECT i nie zostaje najlepszym wynikiem z poziomem wyższym niż REJECT', async () => {
  const { deps } = fakeWeb([PARKED]);
  const result = await resolveSite({ company: PARKED.company, subjectId: 'c4', knownUrls: [], allowPaidSearch: false }, deps);
  assert.equal(result.best?.evidence.category, 'REJECT');
  assert.ok(result.best?.evidence.blockers.includes('parked_domain'));
});

test('filtr wstępny blokuje Brave; bez blokady Brave jest wołany raz, z kontekstem kandydata', async () => {
  const { deps } = fakeWeb([]);
  const calls: unknown[] = [];
  const search = async (query: string, context: unknown) => { calls.push({ query, context }); return ['https://www.treycor.fictional/']; };
  const blocked = await resolveSite({ company: REIACH.company, subjectId: 'c5', knownUrls: [], allowPaidSearch: false }, { ...deps, search });
  assert.ok(blocked.skipped.includes('brave:prefilter'));
  assert.equal(calls.length, 0);
  const allowed = await resolveSite({ company: REIACH.company, subjectId: 'c5', knownUrls: [], allowPaidSearch: true }, { ...deps, search });
  assert.equal(allowed.paidSearches, 1);
  assert.deepEqual((calls[0] as { context: unknown }).context, { subjectId: 'c5', kind: 'site_search' });
});

test('bez fetchera i DNS (tryb offline dry-run) nie ma żadnego wywołania sieci', async () => {
  const result = await resolveSite({ company: REIACH.company, subjectId: 'c6', knownUrls: ['https://rosbren.fictional'], allowPaidSearch: false }, {});
  assert.equal(result.best, null);
  assert.ok(result.skipped.includes('known:no_fetcher'));
});

// ---------- zapis dowodów w izolowanej bazie testowej ----------

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

integration('PostgreSQL: zapis findingu jest idempotentny (upsert), nie zmienia statusu kandydata, wraca jako znany adres', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cand = (await client.query<{ id: string; status: string }>(`SELECT id, status FROM discovery_candidates ORDER BY created_at LIMIT 1`)).rows[0]!;
    const { deps } = fakeWeb([REIACH]);
    const result = await resolveSite({ company: REIACH.company, subjectId: cand.id, knownUrls: ['https://www.treycor.fictional/information'], allowPaidSearch: false }, deps);
    await upsertFinding(client, { candidateId: cand.id }, result.best!);
    await upsertFinding(client, { candidateId: cand.id }, result.best!);
    const rows = (await client.query(`SELECT level, source, score, scorer_version FROM candidate_site_findings WHERE candidate_id = $1`, [cand.id])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].level, 'confirmed');
    const after = (await client.query<{ status: string }>(`SELECT status FROM discovery_candidates WHERE id = $1`, [cand.id])).rows[0]!;
    assert.equal(after.status, cand.status);
    assert.ok((await knownUrlsForCandidate(client, cand.id, { findings: true })).includes('https://www.treycor.fictional/information'), 'zapisana znana podstrona z dowodem');
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
