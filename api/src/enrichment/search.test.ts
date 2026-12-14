import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CREDIT_RESERVE, FREE_PLAN_CREDIT_LIMIT, SearchHaltedError, TavilySearchProvider } from './search.js';

interface Call {
  url: string;
  body: Record<string, unknown> | null;
}

interface FakeOptions {
  usage?: { limit: number | null; usage: number } | 'network-error' | 'usage-429';
  searchStatus?: number;
  searchResults?: Array<{ url: string }>;
}

function fakeTavily(options: FakeOptions = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ url, body });
    if (url.endsWith('/usage')) {
      if (options.usage === 'network-error') throw new Error('ENOTFOUND');
      if (options.usage === 'usage-429') return new Response('{}', { status: 429 });
      const usage = options.usage ?? { limit: 1000, usage: 10 };
      return Response.json({ key: { usage: usage.usage, limit: usage.limit } });
    }
    return new Response(JSON.stringify({ results: options.searchResults ?? [{ url: 'https://talbren.fictional/' }] }), {
      status: options.searchStatus ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return {
    calls,
    fetchImpl,
    usageCalls: () => calls.filter((c) => c.url.endsWith('/usage')).length,
    searchCalls: () => calls.filter((c) => c.url.endsWith('/search')).length,
  };
}

const KEY = 'tvly-test-key-000000';

test('beginBatch odczytuje /usage dokładnie raz, niezależnie od liczby wyszukiwań w partii', async () => {
  const fake = fakeTavily();
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await provider.beginBatch();
  for (let i = 0; i < 10; i += 1) await provider.search(`vornvex ${i}`, 5);
  assert.equal(fake.usageCalls(), 1);
  assert.equal(fake.searchCalls(), 10);
});

test('wyszukiwanie używa wyłącznie basic (1 kredyt) i zwraca adresy URL', async () => {
  const fake = fakeTavily({ searchResults: [{ url: 'https://sparval.fictional/' }, { url: 'https://treyval.fictional/' }] });
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await provider.beginBatch();

  const urls = await provider.search('ACME LTD Glasgow SC900001', 5);

  assert.deepEqual(urls, ['https://sparval.fictional/', 'https://treyval.fictional/']);
  const search = fake.calls.find((c) => c.url.endsWith('/search'));
  assert.equal(search?.body?.search_depth, 'basic');
  assert.equal(search?.body?.max_results, 5);
  assert.equal(provider.localCreditsThisMonth, 1);
});

test('brak beginBatch blokuje wyszukiwanie bez żadnego żądania (fail closed)', async () => {
  const fake = fakeTavily();
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await assert.rejects(() => provider.search('x', 5), SearchHaltedError);
  assert.equal(fake.calls.length, 0);
});

test('konto bez limitu lub z limitem wyższym niż darmowy: beginBatch zatrzymuje, bez wyszukiwania', async () => {
  for (const usage of [{ limit: null, usage: 0 }, { limit: FREE_PLAN_CREDIT_LIMIT + 1, usage: 0 }]) {
    const fake = fakeTavily({ usage });
    const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
    await assert.rejects(() => provider.beginBatch(), SearchHaltedError);
    assert.equal(provider.halted, true);
    await assert.rejects(() => provider.search('x', 5), SearchHaltedError);
    assert.equal(fake.searchCalls(), 0);
  }
});

test('zużycie wyczerpujące limit (limit − zużycie − rezerwa ≤ 0): beginBatch zatrzymuje', async () => {
  const fake = fakeTavily({ usage: { limit: 1000, usage: 960 } });
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await assert.rejects(() => provider.beginBatch(), SearchHaltedError);
  assert.equal(fake.searchCalls(), 0);
});

test('fail closed: błąd sieci przy /usage zatrzymuje i nie wysyła wyszukiwania', async () => {
  const fake = fakeTavily({ usage: 'network-error' });
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await assert.rejects(() => provider.beginBatch(), SearchHaltedError);
  await assert.rejects(() => provider.search('x', 5), SearchHaltedError);
  assert.equal(fake.searchCalls(), 0);
});

test('HTTP 429 przy /usage zatrzymuje bez ponawiania', async () => {
  const fake = fakeTavily({ usage: 'usage-429' });
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await assert.rejects(() => provider.beginBatch(), /429/);
  assert.equal(fake.usageCalls(), 1, 'brak ponowienia odczytu limitu');
  assert.equal(provider.halted, true);
});

test('exclude_domains trafia do żądania tylko wtedy, gdy podano listę; bez dodatkowego kredytu', async () => {
  const fake = fakeTavily();
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await provider.beginBatch();
  await provider.search('ACME', 5, { excludeDomains: ['yell.com', 'cylexvex.fictional'] });
  await provider.search('BETA', 5);
  const [first, second] = fake.calls.filter((c) => c.url.endsWith('/search'));
  assert.deepEqual(first?.body?.exclude_domains, ['yell.com', 'cylexvex.fictional']);
  assert.equal('exclude_domains' in (second?.body ?? {}), false);
  assert.equal(provider.localCreditsThisMonth, 2);
});

test('HTTP 429 przy wyszukiwaniu zatrzymuje: kolejne wywołania nie wysyłają żądań', async () => {
  const fake = fakeTavily({ searchStatus: 429 });
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await provider.beginBatch();
  await assert.rejects(() => provider.search('a', 1), SearchHaltedError);
  await assert.rejects(() => provider.search('b', 1), SearchHaltedError);
  assert.equal(fake.searchCalls(), 1, 'po 429 nie ma ponowienia ani kolejnych żądań');
  assert.equal(fake.usageCalls(), 1);
});

test('budżet partii: dokładnie limit − rezerwa wyszukiwań, potem zatrzymanie bez żądania', async () => {
  const fake = fakeTavily({ usage: { limit: 1000, usage: 0 } });
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await provider.beginBatch();
  const allowed = FREE_PLAN_CREDIT_LIMIT - CREDIT_RESERVE;
  for (let i = 0; i < allowed; i += 1) await provider.search('x', 1);
  await assert.rejects(() => provider.search('x', 1), SearchHaltedError);
  assert.equal(fake.searchCalls(), allowed);
});

test('licznik miesięczny resetuje się w nowym miesiącu UTC', async () => {
  let now = new Date('2026-12-31T23:00:00Z');
  const fake = fakeTavily();
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl, now: () => now });
  await provider.beginBatch();
  await provider.search('x', 1);
  assert.equal(provider.localCreditsThisMonth, 1);
  now = new Date('2027-01-01T00:30:00Z');
  assert.equal(provider.localCreditsThisMonth, 0);
});

test('inny błąd HTTP wyszukiwania (np. 500) zgłasza wyjątek, bez zatrzymania', async () => {
  const fake = fakeTavily({ searchStatus: 500 });
  const provider = new TavilySearchProvider({ apiKey: KEY, fetchImpl: fake.fetchImpl });
  await provider.beginBatch();
  await assert.rejects(() => provider.search('x', 1), /status 500/);
  assert.equal(provider.halted, false);
});
