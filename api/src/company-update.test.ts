import assert from 'node:assert/strict';
import { test } from 'node:test';
import { companyUpdateBody, toCompanyUpdateValues } from './company-update.js';
import { websiteRejected } from './company-update.js';
import { MANUAL_FIELDS, planManualEdit } from './manual-edit.js';

const base = {
  name: '  Acme Ltd  ',
  email: '',
  website: '',
  city: '',
  postcode: '',
  company_number: '',
};

test('blank optional fields become null and the name is trimmed', () => {
  const parsed = companyUpdateBody.parse(base);
  const values = toCompanyUpdateValues(parsed);
  assert.equal(values.name, 'Acme Ltd');
  assert.equal(values.email, null);
  assert.equal(values.website, null);
  assert.equal(values.city, null);
  assert.equal(values.postcode, null);
  assert.equal(values.companyNumber, null);
  assert.equal(values.domain, null);
});

test('email, website, postcode and company number are normalised like on create', () => {
  const values = toCompanyUpdateValues(
    companyUpdateBody.parse({
      ...base,
      email: 'sales@mirbren.fictional',
      website: 'mirbren.fictional',
      postcode: 'ec1a1bb',
      company_number: 'sc900001',
    }),
  );
  assert.equal(values.email, 'sales@mirbren.fictional');
  assert.equal(values.website, 'https://mirbren.fictional/');
  assert.equal(values.domain, 'mirbren.fictional');
  assert.equal(values.postcode, 'EC1A1BB');
  assert.equal(values.postcodeOutward, 'EC1A');
  assert.equal(values.companyNumber, 'SC900001');
});

test('invalid e-mail, website or company number are rejected', () => {
  assert.equal(companyUpdateBody.safeParse({ ...base, email: 'nie-mail' }).success, false);
  assert.equal(websiteRejected('ftp://acme', null), true); // strona: sprawdza endpoint, tylko nową wartość
  assert.equal(companyUpdateBody.safeParse({ ...base, company_number: '12' }).success, false);
});

test('every editable field must be sent, and the name cannot be empty', () => {
  const { city: _city, ...withoutCity } = base;
  assert.equal(companyUpdateBody.safeParse(withoutCity).success, false);
  assert.equal(companyUpdateBody.safeParse({ ...base, name: '   ' }).success, false);
});

test('Strona FB: brak pola = bez zmian, pusty ciąg = usuń, adres zapisywany kanonicznie, zły adres odrzucony', () => {
  assert.equal(toCompanyUpdateValues(companyUpdateBody.parse(base)).facebookUrl, undefined);
  assert.equal(toCompanyUpdateValues(companyUpdateBody.parse({ ...base, facebook_url: '' })).facebookUrl, null);
  assert.equal(
    toCompanyUpdateValues(companyUpdateBody.parse({ ...base, facebook_url: 'facebook.com/AceDecorators/' })).facebookUrl,
    'https://www.facebook.com/AceDecorators',
  );
  assert.equal(companyUpdateBody.safeParse({ ...base, facebook_url: 'https://mirbren.fictional' }).success, false);
});

test('stary błędny adres nie blokuje edycji; nowy błędny jest odrzucany', () => {
  const stored = 'http://www.https//www.talbren.fictional/';
  assert.equal(websiteRejected(stored, stored), false);
  assert.equal(websiteRejected('https://www.talbren.fictional', stored), false);
  assert.equal(websiteRejected('www.https//www.talbren.fictional', stored), true);
  assert.equal(websiteRejected(null, stored), false);
});

test('poprawka błędnego adresu w Company 360: tylko strona, status do weryfikacji', () => {
  const current = Object.fromEntries(MANUAL_FIELDS.map((field) => [field, null])) as Parameters<typeof planManualEdit>[0];
  const plan = planManualEdit({ ...current, website: 'http://www.https//www.talbren.fictional/', domain: null }, { website: 'https://www.talbren.fictional' }, undefined, 'test');
  assert.deepEqual(plan.changes.map((change) => change.field), ['website']);
  assert.ok(plan.sets.some(([column, value]) => column === 'website_status' && value === 'unknown'));
});
