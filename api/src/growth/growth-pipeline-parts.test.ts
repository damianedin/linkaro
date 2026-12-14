import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ReevaluationRow } from './reevaluate.js';
import { buildRecoveryList, recoveryCsv } from './recovery.js';
import { classifyPresence, isWebsiteLead } from './presence.js';
import { MetaPagesAdapter, firstWebsite, matchPage, metaOptionsFromEnv, type MetaPage } from './meta-adapter.js';
import { resolveSite } from './site-resolver.js';

const row = (name: string, proposal: ReevaluationRow['proposal'], extra: Partial<ReevaluationRow> = {}): ReevaluationRow => ({
  id: name, name, status: 'no_email', prefilter: 'proceed', prefilterReasons: [], knownUrls: 0, domainGuesses: 0,
  category: null, domain: null, proposal, reason: 'r', ...extra,
});

test('recovery list orders by action then score and drops no-op rows', () => {
  const items = buildRecoveryList([
    row('Weak', 'review_weak'),
    row('Low', 'recoverable_confirmed', { score: 60 }),
    row('High', 'recoverable_confirmed', { score: 90 }),
    row('Nothing', 'no_change'),
    row('Maybe', 'review_probable'),
  ]);
  assert.deepEqual(items.map((i) => i.name), ['High', 'Low', 'Maybe', 'Weak']);
  assert.equal(items[0]!.action, 'approve_promotion');
});

test('recovery CSV quotes cells and neutralises spreadsheet formulas', () => {
  const csv = recoveryCsv(buildRecoveryList([row('=HYPERLINK("x")', 'recoverable_confirmed')]));
  assert.match(csv, /"'=HYPERLINK\(""x""\)"/);
});

test('presence classes: Facebook-only is a website lead; unclear website is not guessed', () => {
  assert.equal(classifyPresence({ website: 'CONFIRMED', facebook: 'matched' }), 'website_facebook');
  assert.equal(classifyPresence({ website: 'CONFIRMED', facebook: 'unchecked' }), 'website_only');
  assert.equal(classifyPresence({ website: null, facebook: 'matched' }), 'facebook_only');
  assert.equal(classifyPresence({ website: 'REJECT', facebook: 'not_found' }), 'none');
  assert.equal(classifyPresence({ website: 'PROBABLE', facebook: 'matched' }), null);
  assert.equal(classifyPresence({ website: null, facebook: 'unchecked' }), null);
  assert.equal(isWebsiteLead('facebook_only'), true);
  assert.equal(isWebsiteLead('website_only'), false);
});

test('Meta adapter is disabled without flag or token and never calls the network', async () => {
  let calls = 0;
  const fetchImpl = (async () => { calls += 1; return new Response('{}'); }) as typeof fetch;
  const company = { name: 'Acme Joinery Ltd', companyNumber: null, postcode: 'LS1 1AA', city: 'Leeds' };
  assert.equal((await new MetaPagesAdapter({ enabled: false, accessToken: 't', fetchImpl }).lookup(company)).status, 'disabled');
  assert.equal((await new MetaPagesAdapter({ enabled: true, accessToken: null, fetchImpl }).lookup(company)).status, 'disabled');
  assert.equal(calls, 0);
});

test('Meta page matching needs name AND place; two matches are ambiguous', () => {
  const company = { name: 'Acme Joinery Ltd', companyNumber: null, postcode: 'LS1 1AA', city: 'Leeds' };
  const page = (id: string, extra: Partial<MetaPage>): MetaPage => ({ id, name: 'Acme Joinery', link: null, website: null, city: null, postcode: null, ...extra });
  assert.equal(matchPage(company, [page('1', { city: 'Leeds' })])?.id, '1');
  assert.equal(matchPage(company, [page('1', { city: 'York' })]), null, 'name alone is not enough');
  assert.equal(matchPage(company, [page('1', { city: 'Leeds' }), page('2', { postcode: 'LS1 1AA' })]), null);
  assert.equal(firstWebsite('facebook.com/acme talbren.fictional'), 'https://talbren.fictional');
  assert.equal(firstWebsite('javascript:alert(1)'), null);
});

test('resolver records one attempt per source with cost; Brave costs 1, free sources 0', async () => {
  const company = { name: 'Acme Joinery Ltd', companyNumber: '01234567', postcode: 'LS1 1AA', city: 'Leeds' };
  const result = await resolveSite(
    { company, knownUrls: ['https://old.example/'], allowPaidSearch: true, subjectId: 'x' },
    {
      fetchPages: async () => [],
      osm: async () => [],
      search: async () => ['https://found.example/'],
      now: () => new Date('2026-12-10T08:00:00Z'),
    },
  );
  assert.deepEqual(result.attempts.map((a) => [a.source, a.costUnits]), [['known', 0], ['osm', 0], ['brave', 1]]);
  assert.equal(result.attempts[0]!.startedAt, '2026-12-10T08:00:00.000Z');
  assert.ok(result.skipped.includes('future_meta:disabled'));
  assert.equal(result.paidSearches, 1);
});

test('metaOptionsFromEnv: disabled without flag or token file, token never read when the flag is off, request cap bounded', () => {
  let reads = 0;
  const read = () => { reads += 1; return 'tok\n'; };
  assert.equal(new MetaPagesAdapter(metaOptionsFromEnv({}, read)).available, false);
  assert.equal(new MetaPagesAdapter(metaOptionsFromEnv({ META_ACCESS_TOKEN_FILE: '/run/secrets/meta' }, read)).available, false);
  assert.equal(reads, 0, 'flag off: token file not touched');
  assert.equal(new MetaPagesAdapter(metaOptionsFromEnv({ META_DISCOVERY_ENABLED: 'true' }, read)).available, false, 'no token file');
  const on = metaOptionsFromEnv({ META_DISCOVERY_ENABLED: 'true', META_ACCESS_TOKEN_FILE: '/run/secrets/meta', META_MAX_REQUESTS: '9999' }, read);
  assert.equal(on.accessToken, 'tok');
  assert.equal(on.maxRequests, 500);
  assert.equal(new MetaPagesAdapter(on).available, true);
  assert.equal(metaOptionsFromEnv({ META_DISCOVERY_ENABLED: 'true', META_ACCESS_TOKEN_FILE: '/x' }, () => null).accessToken, null);
});