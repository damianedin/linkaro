import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BraveSearchProvider, BRAVE_ENDPOINT } from './brave-search.js';
import { SearchHaltedError } from './search.js';

interface StubCall {
  url: URL;
  headers: Record<string, string>;
}

function stubFetch(responses: Array<{ status: number; body?: unknown }>): { fetchImpl: typeof fetch; calls: StubCall[] } {
  const calls: StubCall[] = [];
  let index = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: new URL(String(input)), headers });
    const next = responses[Math.min(index, responses.length - 1)] ?? { status: 500 };
    index += 1;
    return new Response(JSON.stringify(next.body ?? {}), {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const RESULTS = {
  web: {
    results: [
      { url: 'https://www.zanbren.fictional/contact' },
      { url: 'https://directory.example.com/listing' },
      { url: 'https://shop.zanbren.fictional/' },
      { url: 'not a url' },
      { title: 'no url field' },
    ],
  },
};

test('wyszukiwanie wymaga wcześniejszego beginBatch', async () => {
  const { fetchImpl, calls } = stubFetch([{ status: 200, body: RESULTS }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl });
  await assert.rejects(provider.search('zanbren', 5), SearchHaltedError);
  assert.equal(calls.length, 0);
});

test('żądanie idzie na endpoint Brave z kluczem w nagłówku i parametrami GB', async () => {
  const { fetchImpl, calls } = stubFetch([{ status: 200, body: RESULTS }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl });
  await provider.beginBatch();
  await provider.search('zanbren Ltd Glasgow', 5);

  const call = calls[0];
  assert.equal(calls.length, 1);
  assert.ok(call);
  assert.equal(call.url.origin + call.url.pathname, BRAVE_ENDPOINT);
  assert.equal(call.url.searchParams.get('q'), 'zanbren Ltd Glasgow');
  assert.equal(call.url.searchParams.get('country'), 'gb');
  assert.equal(call.headers['x-subscription-token'], 'PLACEHOLDER_TEST_KEY');
});

test('wyniki są parsowane do adresów, pomijając niepoprawne i wykluczone domeny', async () => {
  const { fetchImpl } = stubFetch([{ status: 200, body: RESULTS }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl });
  await provider.beginBatch();
  const urls = await provider.search('zanbren', 10, { excludeDomains: ['directory.example.com'] });

  assert.deepEqual(urls, ['https://www.zanbren.fictional/contact', 'https://shop.zanbren.fictional/']);
});

test('wykluczenie domeny obejmuje także subdomeny', async () => {
  const { fetchImpl } = stubFetch([{ status: 200, body: RESULTS }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl });
  await provider.beginBatch();
  const urls = await provider.search('zanbren', 10, { excludeDomains: ['zanbren.fictional'] });

  assert.deepEqual(urls, ['https://directory.example.com/listing']);
});

test('limit wyników jest respektowany', async () => {
  const { fetchImpl } = stubFetch([{ status: 200, body: RESULTS }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl });
  await provider.beginBatch();
  const urls = await provider.search('zanbren', 1);

  assert.equal(urls.length, 1);
});

test('HTTP 402 zatrzymuje adapter na stałe, bez kolejnych żądań', async () => {
  const { fetchImpl, calls } = stubFetch([{ status: 402, body: { error: { code: 'USAGE_LIMIT_EXCEEDED' } } }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl });
  await provider.beginBatch();

  await assert.rejects(provider.search('zanbren', 5), SearchHaltedError);
  assert.equal(provider.halted, true);
  await assert.rejects(provider.search('Another', 5), SearchHaltedError);
  await assert.rejects(provider.beginBatch(), SearchHaltedError);
  assert.equal(calls.length, 1);
});

test('HTTP 429 zatrzymuje adapter (bez ponawiania)', async () => {
  const { fetchImpl, calls } = stubFetch([{ status: 429 }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl });
  await provider.beginBatch();

  await assert.rejects(provider.search('zanbren', 5), SearchHaltedError);
  assert.equal(provider.halted, true);
  assert.equal(calls.length, 1);
});

test('inny błąd HTTP nie zatrzymuje adaptera, ale zużywa limit', async () => {
  const { fetchImpl } = stubFetch([{ status: 500 }, { status: 200, body: RESULTS }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl, monthlyLimit: 2 });
  await provider.beginBatch();

  await assert.rejects(provider.search('zanbren', 5), (error: unknown) => !(error instanceof SearchHaltedError));
  assert.equal(provider.halted, false);
  await provider.search('zanbren', 5);
  await assert.rejects(provider.search('Third', 5), SearchHaltedError);
});

test('twardy miesięczny limit blokuje wyszukiwanie przed wysłaniem żądania', async () => {
  const { fetchImpl, calls } = stubFetch([{ status: 200, body: RESULTS }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl, monthlyLimit: 2 });
  await provider.beginBatch();
  await provider.search('one', 5);
  await provider.search('two', 5);

  await assert.rejects(provider.search('three', 5), SearchHaltedError);
  assert.equal(calls.length, 2);
});

test('licznik miesiąca resetuje się w nowym miesiącu', async () => {
  let now = new Date('2026-12-31T23:00:00Z');
  const { fetchImpl, calls } = stubFetch([{ status: 200, body: RESULTS }]);
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl, monthlyLimit: 1, now: () => now });

  await provider.beginBatch();
  await provider.search('december', 5);
  await assert.rejects(provider.beginBatch(), SearchHaltedError);

  now = new Date('2027-01-01T00:30:00Z');
  await provider.beginBatch();
  await provider.search('january', 5);
  assert.equal(calls.length, 2);
});

test('pusty klucz nie tworzy adaptera', () => {
  assert.throws(() => new BraveSearchProvider({ apiKey: '' }), /klucza/);
});

test('kod dostawcy to brave', () => {
  const provider = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY', fetchImpl: stubFetch([{ status: 200 }]).fetchImpl });
  assert.equal(provider.code, 'brave');
});
