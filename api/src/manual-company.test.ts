import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { findManualDuplicates, manualCompanyBody, toCompanyInput, toHttpUrl } from './manual-company.js';
import { normalizeName, normalizePostcode } from './normalize.js';

const VALID = { name: 'zanbren Ltd' };

test('nazwa jest jedynym wymaganym polem; pozostałe mogą być puste', () => {
  const parsed = manualCompanyBody.parse({ name: 'zanbren Ltd', website: '  ', email: '', company_number: '', notes: '' });
  assert.equal(parsed.website, undefined);
  assert.equal(parsed.email, undefined);
  assert.equal(parsed.company_number, undefined);
  assert.equal(parsed.notes, undefined);
  assert.equal(parsed.confirm, false, 'bez jawnej zgody duplikaty blokują zapis');
});

test('pusta nazwa jest odrzucana', () => {
  assert.equal(manualCompanyBody.safeParse({ name: '   ' }).success, false);
});

test('nieprawidłowy e-mail i adres strony są odrzucane', () => {
  assert.equal(manualCompanyBody.safeParse({ ...VALID, email: 'nie-email' }).success, false);
  assert.equal(manualCompanyBody.safeParse({ ...VALID, website: 'javascript:alert(1)' }).success, false);
  assert.equal(manualCompanyBody.safeParse({ ...VALID, website: 'localhost' }).success, false);
});

test('numer Companies House musi mieć 6–8 znaków alfanumerycznych', () => {
  assert.equal(manualCompanyBody.safeParse({ ...VALID, company_number: 'SC12' }).success, false);
  assert.equal(manualCompanyBody.safeParse({ ...VALID, company_number: 'SC900001' }).success, true);
  assert.equal(manualCompanyBody.safeParse({ ...VALID, company_number: 'SC-123' }).success, false);
});

test('toHttpUrl dodaje https tylko przy braku schematu i odrzuca inne protokoły', () => {
  assert.equal(toHttpUrl('vexbren.fictional'), 'https://vexbren.fictional/');
  assert.equal(toHttpUrl('http://vexbren.fictional/a'), 'http://vexbren.fictional/a');
  assert.equal(toHttpUrl('http://www.https//www.vexbren.fictional/'), null);
  assert.equal(toHttpUrl('www.https//www.vexbren.fictional/'), null);
  assert.equal(toHttpUrl('ftp://vexbren.fictional'), null);
  assert.equal(toHttpUrl('not a url'), null);
});

test('ręczna vornvex trafia jako source manual, „do weryfikacji”, bez potwierdzonej strony', () => {
  const body = manualCompanyBody.parse({
    name: 'zanbren Ltd',
    website: 'zanbren.fictional',
    email: 'info@zanbren.fictional',
    company_number: 'sc900001',
    industry: 'sprzątanie biur',
    notes: 'polecone telefonicznie',
  });
  const input = toCompanyInput(body, 'ref-1');
  assert.equal(input.sourceCode, 'manual');
  assert.equal(input.sourceRef, 'ref-1');
  assert.equal(input.verificationStatus, 'needs_review');
  assert.equal(input.website, 'https://zanbren.fictional/');
  assert.equal(input.companyNumber, 'SC900001');
  assert.equal(input.emailRaw, 'info@zanbren.fictional', 'normalizacja e-maila wykonuje insertCompany');
  assert.equal(input.industryLabel, 'sprzątanie biur');
  assert.equal(input.notes, 'polecone telefonicznie');
});

test('brak strony i e-maila nie blokuje zapisu i nie tworzy wartości', () => {
  const input = toCompanyInput(manualCompanyBody.parse(VALID), 'ref-2');
  assert.equal(input.website, null);
  assert.equal(input.emailRaw, null);
  assert.equal(input.verificationStatus, 'needs_review');
});

interface FakeRow {
  id: string;
  name: string;
  city: string | null;
  company_number: string | null;
  email: string | null;
  website: string | null;
  source_code: string;
  status: string;
}

function duplicatePool(rows: FakeRow[]): { db: pg.Pool; params: unknown[][] } {
  const params: unknown[][] = [];
  const db = {
    async query(_sql: string, values: unknown[]) {
      params.push(values);
      return { rows, rowCount: rows.length };
    },
  } as unknown as pg.Pool;
  return { db, params };
}

const EXISTING: FakeRow = {
  id: 'a1',
  name: 'ZANBREN LTD',
  city: 'Glasgow',
  company_number: 'SC900001',
  email: null,
  website: null,
  source_code: 'companies_house',
  status: 'pending',
};

test('wykrywanie duplikatów przekazuje numer CH, e-mail, domenę, nazwę z kodem pocztowym i miasto', async () => {
  const body = manualCompanyBody.parse({
    name: 'zanbren Ltd',
    company_number: 'sc900001',
    email: 'info@zanbren.fictional',
    postcode: 'G1 1AA',
    city: ' Glasgow ',
  });
  const { db, params } = duplicatePool([]);
  await findManualDuplicates(db, body);
  assert.deepEqual(params[0], [
    'SC900001',
    'info@zanbren.fictional',
    'zanbren.fictional',
    normalizeName('zanbren Ltd'),
    normalizePostcode('G1 1AA').outward,
    'glasgow',
  ]);
});

test('kandydat z tej samej okolicy o innej nazwie nie jest zgłaszany jako duplikat', async () => {
  const body = manualCompanyBody.parse({ name: 'Highland Windows Ltd', city: 'Glasgow' });
  const { db } = duplicatePool([{ ...EXISTING, company_number: null }]);
  const matches = await findManualDuplicates(db, body);
  assert.equal(matches.length, 0, 'samo to samo miasto nie wystarcza');
});

test('pewny duplikat ma werdykt confirmed i jest pierwszy na liście', async () => {
  const body = manualCompanyBody.parse({ name: 'zanbren Ltd', company_number: 'SC900001', city: 'Glasgow' });
  const similar = { ...EXISTING, id: 'a2', company_number: null };
  const { db } = duplicatePool([similar, EXISTING]);
  const matches = await findManualDuplicates(db, body);
  assert.equal(matches[0]?.id, 'a1');
  assert.equal(matches[0]?.verdict, 'confirmed');
  assert.equal(matches[1]?.verdict, 'probable');
});

test('e-mail z domeny publicznej nie jest traktowany jako wspólna domena firmy', async () => {
  const body = manualCompanyBody.parse({ name: 'Jan Kowalski Cleaning', email: 'user65@gmail.com' });
  const { db, params } = duplicatePool([]);
  await findManualDuplicates(db, body);
  assert.equal(params[0]?.[2], null, 'gmail.com nie jest domeną firmy');
  assert.equal(params[0]?.[1], 'user65@gmail.com');
});

test('zwracany powód dopasowania odpowiada regule, która trafiła', async () => {
  const body = manualCompanyBody.parse({ name: 'zanbren Ltd', company_number: 'SC900001' });
  const { db } = duplicatePool([EXISTING]);
  const matches = await findManualDuplicates(db, body);
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.match_reason, 'company_number');
});
