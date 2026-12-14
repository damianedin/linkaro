import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WebSearchProvider } from './search.js';
import type { ClaimedCompany, EnrichmentDeps, MxStatus } from './runner.js';
import { findEmailWithoutSite, pickReviewEmail, type EmailFinding } from './email-fallback.js';
import { fetcherFor } from './test-fakes.js';

const COMPANY: ClaimedCompany = {
  id: 'c1',
  name: 'brenval Ltd',
  city: 'Glasgow',
  company_number: 'SC900001',
  postcode: 'G1 1AA',
  website: null,
  domain: null,
  email: null,
  enrichment_attempts: 0,
};

const HOME = 'https://brenval.fictional/';
const HOME_HTML = '<html><body><h1>brenval Ltd</h1><p>Company number SC900001, Glasgow G1 1AA</p><a href="mailto:info@brenval.fictional">Napisz</a></body></html>';

function depsFor(pages: Record<string, string>, mx: MxStatus, links: string[] = [HOME]): EnrichmentDeps {
  const search: WebSearchProvider = {
    code: 'brave',
    beginBatch: async () => undefined,
    search: async () => links,
  } as unknown as WebSearchProvider;
  return {
    pool: {} as EnrichmentDeps['pool'],
    fetcher: fetcherFor(pages).fetcher,
    search,
    checkMx: async () => mx,
  };
}

test('pickReviewEmail odrzuca adresy bez działającego MX i wybiera ogólny przed imiennym', () => {
  const findings: EmailFinding[] = [
    { email: 'user35@mirbren.fictional', kind: 'personal', sourceUrl: HOME, mxStatus: 'ok' },
    { email: 'info@mirbren.fictional', kind: 'general', sourceUrl: HOME, mxStatus: 'ok' },
    { email: 'user36@mirbren.fictional', kind: 'general', sourceUrl: HOME, mxStatus: 'missing' },
  ];
  assert.equal(pickReviewEmail(findings)?.email, 'info@mirbren.fictional');
  assert.equal(pickReviewEmail([{ email: 'user37@mirbren.fictional', kind: 'general', sourceUrl: HOME, mxStatus: 'missing' }]), null);
});

test('znajduje e-mail na stronie, która ma nazwę firmy i numer rejestrowy', async () => {
  const found = await findEmailWithoutSite(COMPANY, depsFor({ [HOME]: HOME_HTML }, 'ok'));
  assert.equal(found?.email, 'info@brenval.fictional');
  assert.equal(found?.sourceUrl, HOME);
  assert.equal(found?.mxStatus, 'ok');
});

test('nie zwraca adresu ze strony, która nie identyfikuje firmy', async () => {
  const other = '<html><body><p>Inna vornvex</p><a href="mailto:info@brenval.fictional">x</a></body></html>';
  assert.equal(await findEmailWithoutSite(COMPANY, depsFor({ [HOME]: other }, 'ok')), null);
});

test('nie zwraca adresu, gdy domena pocztowa nie przyjmuje poczty', async () => {
  assert.equal(await findEmailWithoutSite(COMPANY, depsFor({ [HOME]: HOME_HTML }, 'missing')), null);
});

test('bez wyszukiwarki nie szuka i nie zwraca adresu', async () => {
  const deps = { ...depsFor({ [HOME]: HOME_HTML }, 'ok'), search: null };
  assert.equal(await findEmailWithoutSite(COMPANY, deps), null);
});
