import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PoliteFetcher } from '../enrichment/fetcher.js';
import { scoreEvidence } from './evidence-scorer.js';
import { REIACH } from './fixtures.js';
import { EVIDENCE_PATHS, fetcherDeps } from './reevaluate.js';
import { resolveSite } from './site-resolver.js';

/**
 * Growth v2.2: podstrony dowodowe (/information, /legal, /terms) pobierane przez prawdziwy PoliteFetcher
 * (robots.txt, przekierowania, limity), ale z udawaną siecią – bez żadnego ruchu na zewnątrz.
 */

const page = (body: string) => () =>
  new Response(`<!doctype html><html><body>${body}</body></html>`, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });

const REIACH_HOME = '<h1>treycor Architects</h1><p>8 Darnaway Street, Edinburgh EH3 6BG</p><p>01632 960 001</p>';
const REIACH_INFO_BARE = '<h2>Information</h2><p>treycor Architects Limited. Registered in Scotland No 900012. Registered office 8 Darnaway Street, Edinburgh EH3 6BG.</p>';
const REIACH_INFO_PREFIXED = '<h2>Information</h2><p>treycor Architects Limited. Company number SC900012. Registered office 8 Darnaway Street, Edinburgh EH3 6BG.</p>';

/** Udawana sieć: trasy po pełnym URL, reszta to 404. Zapisuje każdy żądany adres. */
function fakeNetwork(routes: Record<string, () => Response>) {
  const visited: string[] = [];
  const impl = async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    visited.push(url.pathname);
    const route = routes[url.href];
    return route ? route() : new Response('not found', { status: 404 });
  };
  const fetcher = new PoliteFetcher({ fetchImpl: impl as typeof fetch, minIntervalMs: 0, resolve: async () => undefined });
  return { deps: fetcherDeps(fetcher, async () => false), visited };
}

const resolveReiach = (deps: ReturnType<typeof fakeNetwork>['deps']) =>
  resolveSite({ company: REIACH.company, subjectId: 'reiach', knownUrls: ['https://www.treycor.fictional/'], allowPaidSearch: false }, deps);

test('lista podstron dowodowych: /information, /legal, /terms dodane, /about, /contact, /privacy zachowane, bez duplikatów', () => {
  for (const path of ['/information', '/legal', '/terms', '/about', '/contact', '/privacy']) assert.ok(EVIDENCE_PATHS.includes(path), path);
  assert.equal(new Set(EVIDENCE_PATHS).size, EVIDENCE_PATHS.length);
  assert.ok(!EVIDENCE_PATHS.includes('/'));
});

test('treycor: znana jest tylko strona główna, numer „900012” jest na /information → CONFIRMED (bez Brave)', async () => {
  const { deps, visited } = fakeNetwork({
    'https://treycor.fictional/': page(REIACH_HOME),
    'https://treycor.fictional/information': page(REIACH_INFO_BARE),
  });
  const result = await resolveReiach(deps);
  assert.ok(visited.includes('/information'));
  assert.equal(result.best?.evidence.category, 'CONFIRMED', JSON.stringify(result.best?.evidence.signals));
  assert.ok(result.best?.evidence.hardEvidence.includes('ch_number_bare_registered'));
  assert.equal(result.paidSearches, 0);
});

test('treycor: ten sam numer z prefiksem (SC900012) na /information → CONFIRMED', async () => {
  const { deps } = fakeNetwork({
    'https://treycor.fictional/': page(REIACH_HOME),
    'https://treycor.fictional/information': page(REIACH_INFO_PREFIXED),
  });
  const result = await resolveReiach(deps);
  assert.equal(result.best?.evidence.category, 'CONFIRMED');
  assert.ok(result.best?.evidence.hardEvidence.includes('ch_number'), JSON.stringify(result.best?.evidence.hardEvidence));
});

test('treycor: bez /information (404) wynik zostaje PROBABLE – brakujące /legal i /terms niczego nie psują', async () => {
  const { deps, visited } = fakeNetwork({ 'https://treycor.fictional/': page(REIACH_HOME) });
  const result = await resolveReiach(deps);
  assert.ok(visited.includes('/legal') && visited.includes('/terms'));
  assert.equal(result.best?.evidence.category, 'PROBABLE');
});

test('robots.txt zabraniający /information jest respektowany: strona nie jest pobierana, brak CONFIRMED', async () => {
  const { deps, visited } = fakeNetwork({
    'https://treycor.fictional/robots.txt': () => new Response('User-agent: *\nDisallow: /information', { status: 200, headers: { 'content-type': 'text/plain' } }),
    'https://treycor.fictional/': page(REIACH_HOME),
    'https://treycor.fictional/information': page(REIACH_INFO_BARE),
  });
  const result = await resolveReiach(deps);
  assert.ok(!visited.includes('/information'));
  assert.notEqual(result.best?.evidence.category, 'CONFIRMED');
});

test('niedostępna strona główna: żadna podstrona dowodowa nie jest odpytywana', async () => {
  const { deps, visited } = fakeNetwork({});
  await resolveReiach(deps);
  assert.ok(!visited.some((p) => EVIDENCE_PATHS.includes(p)), visited.join(','));
});

// ---------- testy kontrolne: rozszerzenie nie może obniżyć standardu ----------

const score = (domain: string, pages: { url: string; html: string }[], source: 'brave' | 'domain_guess' = 'brave') =>
  scoreEvidence({ company: REIACH.company, domain, pages, source });

test('kontrola: obca vornvex z podobną nazwą (ulmcor Interiors, Glasgow) nie jest CONFIRMED', () => {
  const pages = [
    { url: 'https://ulmcor.fictional/', html: '<h1>ulmcor Interiors</h1><p>Kitchens and bathrooms, 12 Bath Street, Glasgow G2 1HB.</p>' },
    { url: 'https://ulmcor.fictional/legal', html: '<p>ulmcor Interiors Ltd. Registered in Scotland No SC900017.</p>' },
  ];
  for (const source of ['brave', 'domain_guess'] as const) {
    const result = score('ulmcor.fictional', pages, source);
    assert.notEqual(result.category, 'CONFIRMED', `${source}: ${JSON.stringify(result.signals)}`);
    assert.notEqual(result.category, 'PROBABLE', `${source}: obcy numer rejestrowy musi blokować`);
  }
  const withoutNumber = score('ulmcor.fictional', [pages[0]!]);
  assert.notEqual(withoutNumber.category, 'CONFIRMED', JSON.stringify(withoutNumber.signals));
});

test('kontrola: numer spółki na cudzej stronie (bez nazwy firmy) sam nie wystarcza', () => {
  const pages = [
    { url: 'https://vorncor.fictional/', html: '<h1>vorncor</h1><p>Bookkeeping in Edinburgh.</p>' },
    { url: 'https://vorncor.fictional/terms', html: '<p>Client reference: registered in Scotland No 900012.</p>' },
  ];
  const result = score('vorncor.fictional', pages);
  assert.notEqual(result.category, 'CONFIRMED', JSON.stringify(result.signals));
  assert.notEqual(result.category, 'PROBABLE', JSON.stringify(result.signals));
});

test('kontrola: wspólny postcode i adres (np. biuro rachunkowe pod tym samym adresem) nie potwierdza firmy', () => {
  const pages = [
    { url: 'https://brenmir.fictional/', html: '<h1>brenmir</h1><p>8 Darnaway Street, Edinburgh EH3 6BG</p>' },
    { url: 'https://brenmir.fictional/contact', html: '<p>Visit us at 8 Darnaway Street, Edinburgh EH3 6BG.</p>' },
  ];
  const result = score('brenmir.fictional', pages);
  assert.notEqual(result.category, 'CONFIRMED', JSON.stringify(result.signals));
  assert.notEqual(result.category, 'PROBABLE', JSON.stringify(result.signals));
});
