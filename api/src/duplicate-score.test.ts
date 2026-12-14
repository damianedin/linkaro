import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessDuplicate, nameSimilarity } from './duplicate-score.js';

test('ten sam numer Companies House to pewny duplikat, nawet przy innej nazwie', () => {
  const result = assessDuplicate(
    { name: 'zanbren Ltd', companyNumber: 'SC900001' },
    { name: 'Totally Different Name Ltd', companyNumber: 'sc 900001' },
  );
  assert.equal(result.verdict, 'confirmed');
  assert.deepEqual(result.reasons, ['company_number']);
});

test('numer z innymi znakami nie jest porównywany jako pusty', () => {
  const result = assessDuplicate({ name: 'brenval Ltd', companyNumber: null }, { name: 'Zupa Ltd', companyNumber: null });
  assert.equal(result.verdict, 'not_duplicate');
});

test('ta sama nazwa i e-mail to pewny duplikat', () => {
  const result = assessDuplicate(
    { name: 'zanbren Limited', email: 'info@zanbren.fictional' },
    { name: 'ZANBREN LTD', email: 'info@zanbren.fictional' },
  );
  assert.equal(result.verdict, 'confirmed');
});

test('ten sam e-mail przy innej nazwie trafia do weryfikacji, nie jest pewnym duplikatem', () => {
  const result = assessDuplicate(
    { name: 'Sparkle Window Cleaners', email: 'office@vexbren.fictional' },
    { name: 'Harbour Plumbing Services', email: 'office@vexbren.fictional' },
  );
  assert.equal(result.verdict, 'probable');
  assert.ok(result.reasons.includes('email'));
});

test('podobna nazwa i ta sama domena to prawdopodobny duplikat', () => {
  const result = assessDuplicate(
    { name: 'Glasgow Window Cleaning Ltd', domain: 'oberbren.fictional' },
    { name: 'Glasgow Window Cleaning Limited', domain: 'oberbren.fictional' },
  );
  assert.equal(result.verdict, 'probable');
});

test('podobna nazwa w tym samym obszarze kodu pocztowego to prawdopodobny duplikat', () => {
  const result = assessDuplicate(
    { name: 'Highland Joinery Ltd', postcode: 'IV12 5HX' },
    { name: 'Highland Joinery Limited', postcode: 'IV12 2AB' },
  );
  assert.equal(result.verdict, 'probable');
  assert.ok(result.reasons.includes('postcode_area'));
});

test('sama podobna nazwa w innym mieście i obszarze nie łączy firm', () => {
  const result = assessDuplicate(
    { name: 'Premier Electrical Services Ltd', postcode: 'G1 1AA', city: 'Glasgow' },
    { name: 'Premier Electrical Services Ltd', postcode: 'EH1 1AA', city: 'Edinburgh' },
  );
  assert.equal(result.verdict, 'not_duplicate');
});

test('różne nazwy bez wspólnych sygnałów nie są duplikatem', () => {
  const unrelated = assessDuplicate(
    { name: 'Blue Lagoon Bakery', postcode: 'G1 1AA', city: 'Glasgow' },
    { name: 'Northern Tax Advisors', postcode: 'EH1 1AA', city: 'Edinburgh' },
  );
  assert.equal(unrelated.verdict, 'not_duplicate');
});

test('podobieństwo nazw ignoruje kolejność słów i formy prawne', () => {
  assert.equal(nameSimilarity('Smith & Sons Ltd', 'Sons Smith Limited'), 1);
  assert.ok(nameSimilarity('mirbren', 'Zenith Solar') < 0.2);
});

test('pusta nazwa nie daje podobieństwa', () => {
  assert.equal(nameSimilarity('Ltd', 'Limited'), 0);
});
