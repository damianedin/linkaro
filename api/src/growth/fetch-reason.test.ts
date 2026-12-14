import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FetchResult, PageFetcher } from '../enrichment/fetcher.js';
import { fetchRejectReason, websiteVerifierWith } from './discovery-routes.js';
import { fetchSitePages } from './reevaluate.js';

const company = { name: 'brenbren Ltd', companyNumber: 'SC900001', postcode: 'EH1 1AA', city: 'Edinburgh', addressLine: null, phone: null };

/** Fałszywy fetcher: każde wywołanie dostaje gotowy wynik; zapisuje odwiedzone ścieżki. */
function fakeFetcher(result: (url: URL) => FetchResult): { fetcher: PageFetcher; calls: string[] } {
  const calls: string[] = [];
  const fetcher = { fetchHtml: async (url: URL) => { calls.push(url.pathname); return result(url); } } as unknown as PageFetcher;
  return { fetcher, calls };
}

for (const reason of ['robots', 'status', 'timeout', 'network', 'type', 'size', 'unsafe'] as const) {
  test(`verifier: brak strony głównej z powodem „${reason}” bez kodu HTTP → fetch_${reason}`, async () => {
    const verify = websiteVerifierWith(async () => ({ pages: [], homeFailure: { reason } }));
    const result = await verify({ company, urls: ['https://brenbren.fictional/'] });
    assert.equal(result?.category, 'REJECT');
    assert.equal(result?.rejectReason, `fetch_${reason}`);
  });
}

test('mapowanie przyczyny: robots i status niosą kod HTTP, pozostałe go nie dopisują', () => {
  assert.equal(fetchRejectReason({ reason: 'robots', httpStatus: 403 }), 'fetch_robots:403');
  assert.equal(fetchRejectReason({ reason: 'robots', httpStatus: 500 }), 'fetch_robots:500');
  assert.equal(fetchRejectReason({ reason: 'status', httpStatus: 503 }), 'fetch_status:503');
  assert.equal(fetchRejectReason({ reason: 'status' }), 'fetch_status');
  assert.equal(fetchRejectReason({ reason: 'timeout' }), 'fetch_timeout');
  assert.equal(fetchRejectReason({ reason: 'network' }), 'fetch_network');
});

test('verifier: kod HTTP z fetchera trafia do rejectReason (fetch_status:403)', async () => {
  const verify = websiteVerifierWith(async () => ({ pages: [], homeFailure: { reason: 'status', httpStatus: 403 } }));
  const result = await verify({ company, urls: ['https://brenbren.fictional/'] });
  assert.equal(result?.rejectReason, 'fetch_status:403');
});

test('verifier: strona pobrana, ale bez dowodów → powód z scorera (nie fetch_*)', async () => {
  const verify = websiteVerifierWith(async () => ({
    pages: [{ url: 'https://valbren.fictional/', html: '<html><title>Pizza Palace</title><body>Pizza</body></html>' }],
    homeFailure: null,
  }));
  const result = await verify({ company, urls: ['https://valbren.fictional/'] });
  assert.equal(result?.category, 'REJECT');
  assert.ok(result?.rejectReason && !result.rejectReason.startsWith('fetch_'), String(result?.rejectReason));
});

test('fetchSitePages: błąd strony głównej zwraca przyczynę i kod HTTP, bez podstron', async () => {
  const { fetcher, calls } = fakeFetcher(() => ({ ok: false, reason: 'status', httpStatus: 403 }));
  const outcome = await fetchSitePages(fetcher, 'https://brenbren.fictional/', ['/about']);
  assert.deepEqual(outcome, { pages: [], homeFailure: { reason: 'status', httpStatus: 403 } });
  assert.deepEqual(calls, ['/']);
});

test('fetchSitePages: przyczyna bez kodu HTTP nie dostaje pola httpStatus', async () => {
  const { fetcher } = fakeFetcher(() => ({ ok: false, reason: 'timeout' }));
  const outcome = await fetchSitePages(fetcher, 'https://brenbren.fictional/', []);
  assert.deepEqual(outcome, { pages: [], homeFailure: { reason: 'timeout' } });
});

test('fetchSitePages: udana strona główna → brak przyczyny błędu', async () => {
  const { fetcher } = fakeFetcher((url) => ({ ok: true, url, html: '<html></html>' }));
  const outcome = await fetchSitePages(fetcher, 'https://brenbren.fictional/', []);
  assert.equal(outcome.homeFailure, null);
  assert.ok(outcome.pages.length >= 1);
});
