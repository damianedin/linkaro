import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenStreetMapLookup } from './osm-source.js';

function stubFetch(body: unknown, status = 200): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, urls };
}

const company = { name: 'C & K CLEANING LTD', city: 'Glasgow', postcode: 'G75 8TF' };

test('OSM: zwraca stronę, gdy nazwa i kod pocztowy (outward) się zgadzają', async () => {
  const { fetchImpl, urls } = stubFetch([
    {
      name: 'C & K Cleaning',
      address: { postcode: 'G75 9XX', city: 'Glasgow' },
      extratags: { website: 'https://www.ck-cleaning.example.test/' },
    },
  ]);
  const lookup = new OpenStreetMapLookup(fetchImpl);

  const websites = await lookup.websitesFor(company);

  assert.deepEqual(websites, ['https://www.ck-cleaning.example.test/']);
  assert.match(urls[0] ?? '', /nominatim\.openstreetmap\.org\/search/);
  assert.match(urls[0] ?? '', /countrycodes=gb/);
});

test('OSM: odrzuca inną firmę o podobnej nazwie', async () => {
  const { fetchImpl } = stubFetch([
    { name: 'Cleaning CK Ltd', address: { postcode: 'G75 8TF' }, extratags: { website: 'https://other.example.test/' } },
  ]);
  const websites = await new OpenStreetMapLookup(fetchImpl).websitesFor(company);
  assert.deepEqual(websites, []);
});

test('OSM: odrzuca wynik z innej lokalizacji', async () => {
  const { fetchImpl } = stubFetch([
    { name: 'C & K Cleaning', address: { postcode: 'EH1 1AA', city: 'Edinburgh' }, extratags: { website: 'https://far.example.test/' } },
  ]);
  const websites = await new OpenStreetMapLookup(fetchImpl).websitesFor(company);
  assert.deepEqual(websites, []);
});

test('OSM: bez kodu pocztowego dopasowuje po miejscowości', async () => {
  const { fetchImpl } = stubFetch([
    { name: 'C & K Cleaning', address: { city: 'Glasgow' }, extratags: { 'contact:website': 'ck.example.test' } },
  ]);
  const websites = await new OpenStreetMapLookup(fetchImpl).websitesFor({ name: company.name, city: 'Glasgow', postcode: null });
  assert.deepEqual(websites, ['https://ck.example.test/']);
});

test('OSM: pomija niepoprawne adresy i nie zgłasza błędu źródła', async () => {
  const { fetchImpl } = stubFetch([
    { name: 'C & K Cleaning', address: { postcode: 'G75 8TF' }, extratags: { website: 'javascript:alert(1)' } },
  ]);
  assert.deepEqual(await new OpenStreetMapLookup(fetchImpl).websitesFor(company), []);

  const failing = stubFetch({}, 503);
  assert.deepEqual(await new OpenStreetMapLookup(failing.fetchImpl).websitesFor(company), []);
});

test('OSM: kolejne żądania zachowują odstęp co najmniej sekundy', async () => {
  const { fetchImpl, urls } = stubFetch([]);
  const lookup = new OpenStreetMapLookup(fetchImpl);
  const started = Date.now();
  await Promise.all([lookup.websitesFor(company), lookup.websitesFor(company)]);
  assert.equal(urls.length, 2);
  assert.ok(Date.now() - started >= 1_000, 'drugie żądanie czeka na limit 1 na sekundę');
});
