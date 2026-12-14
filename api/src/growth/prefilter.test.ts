import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePrefilter } from './prefilter.js';

const now = new Date('2026-12-10T00:00:00Z');

test('bez sygnałów: proceed i płatne wyszukiwanie dozwolone', () => {
  const result = evaluatePrefilter({ companyStatus: 'active', incorporatedOn: '2015-05-27', now });
  assert.equal(result.status, 'proceed');
  assert.equal(result.allowPaidSearch, true);
});

test('jeden słaby sygnał (wspólny adres rejestracyjny) nie odrzuca firmy: review, Brave nadal dozwolony', () => {
  const result = evaluatePrefilter({ companyStatus: 'active', sharedAddressCount: 4, now });
  assert.equal(result.status, 'review');
  assert.equal(result.allowPaidSearch, true);
  assert.deepEqual(result.reasons.map((r) => r.code), ['shared_registered_address']);
});

test('dwa słabe sygnały (nowa vornvex + wspólny adres): deprioritize – tylko darmowe źródła', () => {
  const result = evaluatePrefilter({ companyStatus: 'active', incorporatedOn: '2026-10-01', sharedAddressCount: 5, now });
  assert.equal(result.status, 'deprioritize');
  assert.equal(result.allowPaidSearch, false);
});

test('rozliczenia „dormant” to sygnał mocny: deprioritize (nie odrzucenie)', () => {
  const result = evaluatePrefilter({ companyStatus: 'active', lastAccountsType: 'dormant', now });
  assert.equal(result.status, 'deprioritize');
  assert.ok(result.reasons.some((r) => r.code === 'dormant_accounts' && r.strength === 'strong'));
});

test('jeden dyrektor to tylko informacja (nie obniża priorytetu)', () => {
  const result = evaluatePrefilter({ companyStatus: 'active', activeOfficers: 1, now });
  assert.equal(result.status, 'proceed');
});

test('znany adres strony zawsze proceed i bez Brave (sprawdzenie bezpłatne)', () => {
  const result = evaluatePrefilter({ companyStatus: 'active', lastAccountsType: 'dormant', hasKnownUrl: true, now });
  assert.equal(result.status, 'proceed');
  assert.equal(result.allowPaidSearch, false);
});

test('niepewne dane (brak profilu CH) nie obniżają priorytetu', () => {
  assert.equal(evaluatePrefilter({ now }).status, 'proceed');
  assert.equal(evaluatePrefilter({ incorporatedOn: 'not-a-date', now }).status, 'proceed');
});

test('segment o niskiej wydajności to słaby sygnał tylko gdy wszystkie SIC należą do segmentu', () => {
  assert.equal(evaluatePrefilter({ sicCodes: ['69201'], lowYieldSic: ['69201'], now }).status, 'review');
  assert.equal(evaluatePrefilter({ sicCodes: ['69201', '71111'], lowYieldSic: ['69201'], now }).status, 'proceed');
});
