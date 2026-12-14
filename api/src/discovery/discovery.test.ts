import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequestLimiter } from './rate-limiter.js';
import { matchesRegion, toCompanyInput, type DiscoveryJob } from './runner.js';
import {
  CompaniesHouseSource,
  FixtureCompanySource,
  RateLimitedError,
  toSearchHit,
  type SearchHit,
} from './sources.js';

const job: DiscoveryJob = {
  id: '00000000-0000-4000-8000-000000000001',
  source_code: 'companies_house',
  sic_codes: ['81210'],
  location: 'Scotland',
  region_filter: 'Scotland',
  target_count: 100,
  status: 'running',
  sic_index: 0,
  next_start_index: 0,
  fetched_count: 0,
  created_count: 0,
  existing_count: 0,
  filtered_count: 0,
  duplicate_candidates_created: 0,
};

const sampleItem = {
  company_number: '12345678',
  company_name: 'zanbren Ltd',
  company_status: 'active',
  registered_office_address: {
    postal_code: 'G1 1AA',
    locality: 'Glasgow',
    region: 'Scotland',
    country: 'United Kingdom',
  },
  sic_codes: ['81210'],
};

/** Zwraca fałszywy fetch, który zapisuje wywołania i odpowiada zadaną odpowiedzią. */
function fakeFetch(respond: (url: URL) => Response) {
  const calls: Array<{ url: URL; headers: Record<string, string> }> = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    return respond(url);
  }) as typeof fetch;
  return { fn, calls };
}

test('RequestLimiter spaces requests by the minimum interval', async () => {
  let clock = 1_000;
  const sleeps: number[] = [];
  const limiter = new RequestLimiter(
    600,
    () => clock,
    async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  );
  await limiter.acquire();
  await limiter.acquire();
  await limiter.acquire();
  assert.deepEqual(sleeps, [600, 600]);
});

test('RequestLimiter penalize delays the next request', async () => {
  let clock = 0;
  const sleeps: number[] = [];
  const limiter = new RequestLimiter(
    100,
    () => clock,
    async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  );
  limiter.penalize(5_000);
  await limiter.acquire();
  assert.deepEqual(sleeps, [5_000]);
});

test('CompaniesHouseSource sends SIC, location, paging and Basic auth; maps the response', async () => {
  const { fn, calls } = fakeFetch(
    () =>
      new Response(JSON.stringify({ items: [sampleItem], hits: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  const source = new CompaniesHouseSource('PLACEHOLDER_TEST_KEY', new RequestLimiter(0), fn);
  const page = await source.search({ sicCode: '81210', location: 'Scotland', startIndex: 200, size: 100 });

  const url = calls[0]!.url;
  assert.equal(url.origin, 'https://api.company-information.service.gov.uk');
  assert.equal(url.pathname, '/advanced-search/companies');
  assert.equal(url.searchParams.get('sic_codes'), '81210');
  assert.equal(url.searchParams.get('location'), 'Scotland');
  assert.equal(url.searchParams.get('start_index'), '200');
  assert.equal(url.searchParams.get('size'), '100');
  assert.equal(url.searchParams.get('company_status'), 'active');
  assert.equal(calls[0]!.headers.Authorization, `Basic ${Buffer.from('PLACEHOLDER_TEST_KEY:').toString('base64')}`);

  assert.equal(page.totalResults, 1);
  assert.equal(page.hits[0]?.companyNumber, '12345678');
  assert.equal(page.hits[0]?.postcode, 'G1 1AA');
  assert.equal(page.hits[0]?.locality, 'Glasgow');
  assert.equal(page.hits[0]?.sourceUrl, 'https://find-and-update.company-information.service.gov.uk/company/12345678');
});

test('CompaniesHouseSource turns HTTP 429 into RateLimitedError with Retry-After', async () => {
  const { fn } = fakeFetch(() => new Response('', { status: 429, headers: { 'retry-after': '30' } }));
  const limiter = new RequestLimiter(0);
  const source = new CompaniesHouseSource('PLACEHOLDER_TEST_KEY', limiter, fn);
  await assert.rejects(
    () => source.search({ sicCode: '81210', location: null, startIndex: 0, size: 100 }),
    (error: unknown) => error instanceof RateLimitedError && error.retryAfterMs === 30_000,
  );
});

test('CompaniesHouseSource treats HTTP 404 as an empty result', async () => {
  const { fn } = fakeFetch(() => new Response('', { status: 404 }));
  const source = new CompaniesHouseSource('PLACEHOLDER_TEST_KEY', new RequestLimiter(0), fn);
  const page = await source.search({ sicCode: '81210', location: null, startIndex: 0, size: 100 });
  assert.deepEqual(page, { hits: [], totalResults: 0 });
});

test('CompaniesHouseSource raises on other HTTP errors', async () => {
  const { fn } = fakeFetch(() => new Response('', { status: 500 }));
  const source = new CompaniesHouseSource('PLACEHOLDER_TEST_KEY', new RequestLimiter(0), fn);
  await assert.rejects(() => source.search({ sicCode: '81210', location: null, startIndex: 0, size: 100 }), /HTTP 500/);
});

test('toSearchHit keeps missing address parts as null', () => {
  const hit = toSearchHit({ company_number: 'X1', company_name: 'No Address Ltd' });
  assert.equal(hit.postcode, null);
  assert.equal(hit.region, null);
  assert.deepEqual(hit.sicCodes, []);
});

test('FixtureCompanySource pages deterministically and stops at the total', async () => {
  const source = new FixtureCompanySource(150);
  const first = await source.search({ sicCode: '81210', location: null, startIndex: 0, size: 100 });
  const second = await source.search({ sicCode: '81210', location: null, startIndex: 100, size: 100 });
  const third = await source.search({ sicCode: '81210', location: null, startIndex: 200, size: 100 });
  assert.equal(first.hits.length, 100);
  assert.equal(second.hits.length, 50);
  assert.equal(third.hits.length, 0);
  assert.equal(first.totalResults, 150);
  assert.ok(first.hits.every((hit) => hit.companyNumber.startsWith('FX81210')));
  const numbers = new Set([...first.hits, ...second.hits].map((hit) => hit.companyNumber));
  assert.equal(numbers.size, 150);
});

test('matchesRegion filters case-insensitively and passes everything without a filter', () => {
  const scottish: SearchHit = {
    companyNumber: 'A',
    companyName: 'A',
    postcode: null,
    locality: 'Edinburgh',
    region: 'Scotland',
    country: null,
    sicCodes: [],
    sourceUrl: '',
  };
  const english: SearchHit = { ...scottish, region: 'England', locality: 'Leeds' };
  assert.equal(matchesRegion(scottish, 'scotland'), true);
  assert.equal(matchesRegion(english, 'scotland'), false);
  assert.equal(matchesRegion(english, null), true);
  assert.equal(matchesRegion(scottish, 'edinb'), true);
});

test('toCompanyInput records provenance, review status and no industry or contact data', () => {
  const retrievedAt = new Date('2026-12-07T10:00:00.000Z');
  const input = toCompanyInput(toSearchHit(sampleItem), job, retrievedAt);
  assert.equal(input.sourceCode, 'companies_house');
  assert.equal(input.sourceRef, '12345678');
  assert.equal(input.verificationStatus, 'needs_review');
  assert.equal(input.acquiredAt, '2026-12-07');
  assert.equal(input.discoveryJobId, job.id);
  assert.equal(input.sourceRetrievedAt?.toISOString(), retrievedAt.toISOString());
  assert.equal(input.city, 'Glasgow, Scotland');
  assert.equal(input.emailRaw, undefined);
});
