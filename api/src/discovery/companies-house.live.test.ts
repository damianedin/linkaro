import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequestLimiter } from './rate-limiter.js';
import { CompaniesHouseSource } from './sources.js';

/**
 * Test na żywym API Companies House. Uruchamia się WYŁĄCZNIE gdy ustawiono COMPANIES_HOUSE_API_KEY;
 * bez klucza test jest pominięty i nie wykonuje żadnego połączenia sieciowego.
 * Wykonuje maksymalnie 3 zapytania (limit 600 ms między nimi) i nic nie zapisuje do bazy.
 */
const apiKey = process.env.COMPANIES_HOUSE_API_KEY?.trim();
const skipReason = apiKey ? false : 'brak COMPANIES_HOUSE_API_KEY — test na żywym API pominięty';

test('Companies House: format odpowiedzi, stronicowanie i mapowanie pól', { skip: skipReason }, async () => {
  const source = new CompaniesHouseSource(apiKey as string, new RequestLimiter(600));

  const first = await source.search({ sicCode: '81210', location: 'Scotland', startIndex: 0, size: 10 });
  assert.ok(Array.isArray(first.hits), 'hits musi być tablicą');
  assert.ok(Number.isInteger(first.totalResults) && first.totalResults >= 0, 'totalResults musi być liczbą');
  assert.ok(first.hits.length <= 10, 'size=10 nie może zwrócić więcej niż 10 pozycji');

  for (const hit of first.hits) {
    assert.match(hit.companyNumber, /^[A-Z0-9]{6,8}$/i, 'numer rejestrowy w formacie CH');
    assert.ok(hit.companyName.length > 0, 'nazwa firmy wymagana');
    assert.equal(hit.sourceUrl, `https://find-and-update.company-information.service.gov.uk/company/${hit.companyNumber}`);
  }

  if (first.totalResults > 10) {
    const second = await source.search({ sicCode: '81210', location: 'Scotland', startIndex: 10, size: 10 });
    const firstNumbers = new Set(first.hits.map((hit) => hit.companyNumber));
    const overlap = second.hits.filter((hit) => firstNumbers.has(hit.companyNumber));
    assert.equal(overlap.length, 0, 'kolejna strona nie może powtarzać poprzedniej');
  }
});
