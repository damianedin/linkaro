import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSearchQuery, rankSearchUrls, type SearchCompany } from './search-query.js';

const wireIn: SearchCompany = {
  name: 'DUNVAL SERVICES LIMITED',
  city: 'Wishaw',
  postcode: 'ML2 0BG',
  company_number: 'SC900007',
};

test('buildSearchQuery: quoted name without legal form, city, outward postcode, number and hint', () => {
  const query = buildSearchQuery(wireIn);
  assert.equal(query.text, '"DUNVAL SERVICES" Wishaw ML2 SC900007 official website');
});

test('buildSearchQuery: omits missing city, postcode and number', () => {
  const query = buildSearchQuery({ name: 'C & K CLEANING LTD', city: null, postcode: null, company_number: null });
  assert.equal(query.text, '"C & K CLEANING" official website');
});

test('buildSearchQuery: strips stacked legal forms and quote characters', () => {
  const query = buildSearchQuery({ name: '"ACME" SERVICES LTD.', city: null, postcode: null, company_number: null });
  assert.equal(query.text, '"ACME SERVICES" official website');
});

test('buildSearchQuery: exclude list covers registries, directories and blocked sites', () => {
  const { excludeDomains } = buildSearchQuery(wireIn);
  for (const domain of ['companieshouse.gov.uk', 'yell.com', 'linkedin.com', 'cylexvex.fictional', 'tavily.com']) {
    assert.ok(excludeDomains.includes(domain), `brak ${domain}`);
  }
});

test('rankSearchUrls: drops blocked, unparseable and duplicate hosts', () => {
  const ranked = rankSearchUrls(
    [
      'https://www.yell.com/biz/dunval',
      'https://find-and-update.company-information.service.gov.uk/company/SC900007',
      'not a url at all ::',
      'https://dunval.fictional/',
      'https://www.dunval.fictional/contact',
    ],
    wireIn,
  );
  assert.deepEqual(ranked, ['https://dunval.fictional/']);
});

test('rankSearchUrls: domain matching the name ranks above unrelated directories', () => {
  const ranked = rankSearchUrls(
    ['https://kelval.fictional/', 'https://dunval.fictional/'],
    wireIn,
  );
  assert.equal(ranked[0], 'https://dunval.fictional/');
});

test('rankSearchUrls: city in domain breaks ties between equal name matches', () => {
  const ranked = rankSearchUrls(
    ['https://dunval.fictional/', 'https://dunvalwishaw.fictional/'],
    wireIn,
  );
  assert.equal(ranked[0], 'https://dunvalwishaw.fictional/');
});

test('rankSearchUrls: keeps similar-name domains for confirmation instead of treating them as proof', () => {
  const ranked = rankSearchUrls(['https://quilval.fictional/'], {
    name: 'C & K CLEANING LTD',
    city: 'Glasgow',
    postcode: 'G75 8TF',
    company_number: 'SC900004',
  });
  assert.deepEqual(ranked, ['https://quilval.fictional/']);
});
