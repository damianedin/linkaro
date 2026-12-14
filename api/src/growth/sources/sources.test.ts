import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MetaPagesAdapter } from '../meta-adapter.js';
import { assessLead, leadReasons, packageForHealth, TIDYROW_PACKAGES } from '../lead-intelligence.js';
import { detectWebsiteSignals } from '../website-signals.js';
import {
  BraveSource,
  CompaniesHouseSource,
  GooglePlacesSource,
  LinkaroSource,
  MetaSource,
  OverpassSource,
  fromClaim,
  fromSelfRegistration,
  mapBraveHits,
  mapCompaniesHouse,
  mapGooglePlaces,
  mapLinkaroCompany,
  mapOverpass,
  overpassQuery,
  splitWebPresence,
} from './adapters.js';
import { PRESENCE_LABEL, mergeSourceRecords } from './merge.js';
import { runDiscoveryJob, validateJobSpec, type DiscoveryJobSpec } from '../discovery-v2.js';
import { SourceRegistry } from './registry.js';
import { SOURCE_IDS, SourcePolicyError, sourceRecord, type SourceAdapter, type SourceRecord } from './types.js';

const NOW = new Date('2026-12-10T12:00:00Z');
const FIELDS = ['source', 'external_id', 'legal_name', 'trading_name', 'address', 'postcode', 'city', 'phone', 'email', 'website', 'facebook', 'instagram', 'source_url', 'evidence', 'confidence', 'checked_at', 'cost_units'];

// ------------------------------------------------------------------ fixtures (kształt oficjalnych odpowiedzi API)
const CH_SEARCH = {
  items: [
    { company_number: 'sc900012', title: 'TREYCOR ARCHITECTS LIMITED', company_status: 'active', date_of_creation: '1992-11-02', address: { address_line_1: '6 Darnaway Street', locality: 'Edinburgh', postal_code: 'eh3 6bg' } },
    { company_number: '00000000', title: 'INVALID' },
  ],
};
const OVERPASS = {
  elements: [
    { type: 'node', id: 101, tags: { name: 'Bloom Hair Studio', shop: 'hairdresser', 'addr:housenumber': '12', 'addr:street': 'High Street', 'addr:postcode': 'EH1 1AA', 'addr:city': 'Edinburgh', 'contact:facebook': 'https://www.facebook.com/bloomhairedi', phone: '+44 131 000 0000' } },
    { type: 'way', id: 202, tags: { name: 'vorntal', amenity: 'cafe', website: 'https://vorntal.fictional' } },
    { type: 'node', id: 303, tags: {} },
  ],
};
const PLACES = {
  places: [{
    id: 'ChIJ123', displayName: { text: 'Bloom Hair Studio' }, formattedAddress: '12 High St, Edinburgh EH1 1AA, UK', nationalPhoneNumber: '0131 000 0000',
    googleMapsUri: 'https://maps.google.com/?cid=1', businessStatus: 'OPERATIONAL',
    addressComponents: [{ longText: 'EH1 1AA', types: ['postal_code'] }, { longText: 'Edinburgh', types: ['postal_town'] }],
  }],
};

test('every source maps to the common record format with all fields', () => {
  const records: SourceRecord[] = [
    ...mapCompaniesHouse(CH_SEARCH, NOW),
    ...mapOverpass(OVERPASS, NOW),
    ...mapGooglePlaces(PLACES, NOW),
    ...mapBraveHits([{ url: 'https://vorntal.fictional/', title: 'vorntal' }], 'vorntal EH1', NOW),
    mapLinkaroCompany({ id: '11111111-1111-4111-8111-111111111111', name: 'vorntal Ltd', company_number: '01234567', website: 'vorntal.fictional', email: null, phone: null, address_line: null, postcode: 'eh1 2bb', city: 'Edinburgh', website_status: 'confirmed' }, NOW),
    fromSelfRegistration({ id: 'r1', businessName: 'Bloom', email: 'Owner@Bloom.example', emailVerified: false, facebook: 'facebook.com/bloomhairedi' }, NOW),
  ];
  for (const record of records) {
    assert.deepEqual(Object.keys(record).sort(), [...FIELDS].sort(), record.source);
    assert.ok(SOURCE_IDS.includes(record.source));
    assert.ok(record.confidence >= 0 && record.confidence <= 1);
    assert.equal(record.checked_at, NOW.toISOString());
  }
  const ch = records[0]!;
  assert.equal(ch.external_id, 'SC900012');
  assert.equal(ch.postcode, 'EH3 6BG');
  assert.equal(records.filter((record) => record.source === 'companies_house').length, 1, 'invalid CH number dropped');
  const osm = records.find((record) => record.external_id === 'node/101')!;
  assert.equal(osm.facebook, 'https://www.facebook.com/bloomhairedi');
  assert.equal(osm.website, null);
  assert.equal(records.filter((record) => record.source === 'osm').length, 2, 'unnamed OSM element dropped');
  const places = records.find((record) => record.source === 'google_places')!;
  assert.equal(places.postcode, 'EH1 1AA');
  assert.equal(places.cost_units, 1);
  assert.equal(records.find((record) => record.source === 'self_registration')!.email, 'owner@bloom.example');
});

test('splitWebPresence separates website, Facebook and Instagram and ignores non-http schemes', () => {
  assert.deepEqual(splitWebPresence(['https://fb.com/x', 'instagram.com/y', 'mailto:user20@treybren.fictional', 'https://brenvex.fictional']), {
    website: 'https://brenvex.fictional', facebook: 'https://fb.com/x', instagram: 'https://instagram.com/y',
  });
});

test('overpass query escapes the name and is bounded', () => {
  const query = overpassQuery({ name: 'Bob "the" (Barber)', city: 'Leeds', limit: 500 });
  assert.match(query, /\\"the\\"/);
  assert.ok(query.includes('\\\\(Barber\\\\)'), query);
  assert.match(query, /out tags 50;$/);
});

test('claim feeds the registry only after human approval', () => {
  const base = { claimId: 'c1', companyId: '11111111-1111-4111-8111-111111111111', companyName: 'vorntal Ltd', appliedUpdates: [{ field: 'website', value: 'https://vorntal.fictional' }] };
  assert.equal(fromClaim({ ...base, status: 'verified' }, NOW), null);
  const record = fromClaim({ ...base, status: 'approved' }, NOW)!;
  assert.equal(record.website, 'https://vorntal.fictional');
  assert.equal(record.confidence, 0.95);
});

// ------------------------------------------------------------------ rejestr: zasady
function fake(id: SourceAdapter['id'], cost: number, state: 'enabled' | 'blocked' = 'enabled', fail = false): SourceAdapter & { calls: number } {
  return {
    id, kind: cost > 0 ? 'paid_search' : 'open_data', official: true, costPerCall: cost, calls: 0,
    status: () => (state === 'enabled' ? { state } : { state, reason: 'NEEDS DAMIAN' }),
    async search() {
      this.calls += 1;
      if (fail) throw new Error('boom');
      return [sourceRecord({ source: id, external_id: `${id}-1`, trading_name: 'X', cost_units: cost }, NOW)];
    },
  };
}

test('registry refuses unofficial sources and duplicate registration', () => {
  const registry = new SourceRegistry();
  assert.throws(() => registry.register({ ...fake('osm', 0), official: false }), SourcePolicyError);
  registry.register(fake('osm', 0));
  assert.throws(() => registry.register(fake('osm', 0)), SourcePolicyError);
});

test('registry: paid sources need allowPaid and budget; blocked sources make no calls; errors do not stop the run', async () => {
  const osm = fake('osm', 0);
  const brave = fake('brave', 1);
  const places = fake('google_places', 1);
  const meta = fake('meta', 0, 'blocked');
  const ch = fake('companies_house', 0, 'enabled', true);
  const registry = new SourceRegistry().register(osm).register(brave).register(places).register(meta).register(ch);

  const free = await registry.run({ name: 'X' }, {}, NOW);
  assert.equal(brave.calls + places.calls + meta.calls, 0);
  assert.equal(free.costUnits, 0);
  assert.deepEqual(free.attempts.map((attempt) => [attempt.source, attempt.outcome]), [['osm', 'ok'], ['brave', 'skipped'], ['google_places', 'skipped'], ['meta', 'skipped'], ['companies_house', 'error']]);
  assert.equal(free.attempts[1]!.reason, 'paid_source_requires_approval');

  const paid = await registry.run({ name: 'X' }, { allowPaid: true, maxCostUnits: 1 }, NOW);
  assert.equal(brave.calls, 1);
  assert.equal(places.calls, 0, 'second paid source exceeds budget');
  assert.equal(paid.attempts.find((attempt) => attempt.source === 'google_places')!.reason, 'budget_exhausted');
  assert.equal(paid.costUnits, 1);
});

test('real adapters: Meta and Google Places are BLOCKED without access, keyless sources disabled, no network calls', async () => {
  let calls = 0;
  const fetchJson = async () => { calls += 1; return {}; };
  const registry = new SourceRegistry()
    .register(new CompaniesHouseSource({ apiKey: null, fetchJson }))
    .register(new OverpassSource({ fetchJson }))
    .register(new BraveSource({ client: null }))
    .register(new MetaSource(new MetaPagesAdapter({ enabled: false })))
    .register(new GooglePlacesSource({ enabled: false, apiKey: null, fetchJson }))
    .register(new LinkaroSource({ load: async () => [] }));
  const states = Object.fromEntries(registry.list().map((item) => [item.id, item.state]));
  assert.deepEqual(states, { companies_house: 'disabled', osm: 'enabled', brave: 'disabled', meta: 'blocked', google_places: 'blocked', linkaro: 'enabled' });
  await registry.run({ name: '' }, { allowPaid: true, maxCostUnits: 10, only: ['companies_house', 'brave', 'meta', 'google_places'] }, NOW);
  assert.equal(calls, 0);
});

test('Google Places adapter sends the field mask and API key only in headers (fixture HTTP)', async () => {
  const seen: { url: string; headers?: Record<string, string>; body?: string }[] = [];
  const source = new GooglePlacesSource({ enabled: true, apiKey: 'PLACEHOLDER-KEY-123', fetchJson: async (url, init) => { seen.push({ url, headers: init?.headers, body: init?.body }); return PLACES; } });
  const records = await source.search({ name: 'Bloom Hair Studio', postcode: 'EH1 1AA' }, NOW);
  assert.equal(records.length, 1);
  assert.ok(!seen[0]!.url.includes('PLACEHOLDER-KEY-123'), 'key not in URL');
  assert.equal(seen[0]!.headers!['x-goog-api-key'], 'PLACEHOLDER-KEY-123');
  assert.match(seen[0]!.headers!['x-goog-fieldmask']!, /places\.websiteUri/);
  assert.equal(JSON.parse(seen[0]!.body!).regionCode, 'GB');
});

// ------------------------------------------------------------------ Identity: łączenie i obecność
test('merge joins records across sources by CH number, domain and Facebook page; refuses to join different CH numbers', () => {
  const linkaroId = '11111111-1111-4111-8111-111111111111';
  const records = [
    ...mapCompaniesHouse({ items: [{ company_number: '01234567', title: 'VORNTAL LTD', company_status: 'active', address: { postal_code: 'EH1 2BB', locality: 'Edinburgh' } }] }, NOW),
    mapLinkaroCompany({ id: linkaroId, name: 'vorntal Ltd', company_number: '01234567', website: 'https://www.vorntal.fictional', email: 'user63@vorntal.fictional', phone: null, address_line: null, postcode: 'EH1 2BB', city: 'Edinburgh', website_status: 'confirmed' }, NOW),
    ...mapOverpass({ elements: [{ type: 'way', id: 202, tags: { name: 'vorntal', website: 'https://vorntal.fictional' } }] }, NOW),
    ...mapOverpass({ elements: [{ type: 'node', id: 101, tags: { name: 'Bloom Hair Studio', 'contact:facebook': 'https://www.facebook.com/bloomhairedi', 'addr:postcode': 'EH1 1AA' } }] }, NOW),
    sourceRecord({ source: 'meta', external_id: '9001', trading_name: 'Bloom Hair Studio', facebook: 'https://facebook.com/bloomhairedi/', confidence: 0.7 }, NOW),
    // Inna firma z tą samą domeną (np. wspólny hosting rodziny firm) – różny numer CH → bez łączenia.
    sourceRecord({ source: 'linkaro', external_id: 'other', legal_name: 'vorntal Catering Ltd', website: 'https://vorntal.fictional', evidence: ['CH 07654321'], confidence: 0.8 }, NOW),
    // Facebook przez facebook.com nie łączy po domenie (domena współdzielona).
    sourceRecord({ source: 'brave', external_id: 'https://facebook.com/other', facebook: 'https://facebook.com/someoneelse', website: null, confidence: 0.3 }, NOW),
  ];
  const { businesses, conflicts } = mergeSourceRecords(records);
  const cafe = businesses.find((business) => business.ch_number === '01234567')!;
  assert.deepEqual(cafe.sources, ['companies_house', 'linkaro', 'osm']);
  assert.equal(cafe.legal_name, 'VORNTAL LTD', 'legal name from the register');
  assert.equal(cafe.email, 'user63@vorntal.fictional');
  assert.equal(cafe.presence, 'website_only');
  const bloom = businesses.find((business) => business.trading_name === 'Bloom Hair Studio')!;
  assert.deepEqual(bloom.sources.sort(), ['meta', 'osm']);
  assert.equal(bloom.presence, 'facebook_only');
  assert.equal(bloom.potential_tidyrow_website_lead, true);
  assert.equal(cafe.potential_tidyrow_website_lead, false);
  assert.equal(PRESENCE_LABEL[bloom.presence!], 'FACEBOOK ONLY');
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0]!.ch_numbers, ['01234567', '07654321']);
  assert.equal(businesses.length, 4);
});

test('presence: unconfirmed search-only website stays unknown; checked with nothing found is NO WEBSITE / NO FACEBOOK', () => {
  const guessed = mergeSourceRecords([
    sourceRecord({ source: 'brave', external_id: 'u', website: 'https://valvex.fictional', confidence: 0.3 }, NOW),
  ]).businesses[0]!;
  assert.equal(guessed.presence, null);
  const nothing = mergeSourceRecords([
    ...mapGooglePlaces({ places: [{ id: 'p1', displayName: { text: 'Tiny Joinery' } }] }, NOW),
  ]).businesses[0]!;
  assert.equal(nothing.presence, 'none');
  assert.equal(PRESENCE_LABEL.none, 'NO WEBSITE / NO FACEBOOK');
  assert.equal(PRESENCE_LABEL.website_facebook, 'WEBSITE + FACEBOOK');
});

// ------------------------------------------------------------------ Lead Intelligence na fixtures HTML
const GOOD_HTML = `<!doctype html><html><head><title>Bloom Hair Studio – Edinburgh hairdresser</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="description" content="Award-winning hair salon in Edinburgh city centre, cuts and colour.">
<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC"></script></head><body><h1>Bloom Hair Studio</h1>
<p>${'Friendly salon in the heart of Edinburgh. '.repeat(20)}</p><a href="https://www.fresha.com/book-now/bloom">Book now</a>
<form action="/contact"><input type="email" name="email"><textarea name="message"></textarea></form><footer>© 2026 Bloom</footer></body></html>`;
const WEAK_HTML = `<html><head><title>Home</title></head><body><p>Welcome. Call us.</p><footer>© 2019 Joe Joinery</footer></body></html>`;

test('website signals detect analytics, SEO, mobile, lead capture, booking, thin and stale pages', () => {
  const good = detectWebsiteSignals({ url: 'https://bloom.example', html: GOOD_HTML, responseMs: 800, now: NOW });
  assert.deepEqual(good.analytics, ['google_analytics']);
  assert.equal(good.mobileViewport, true);
  assert.deepEqual(good.seo, { title: true, metaDescription: true, h1: true, titleLength: 41 });
  assert.equal(good.leadCapture, true);
  assert.ok(good.booking.includes('fresha'));
  assert.equal(good.thin, false);
  const weak = detectWebsiteSignals({ url: 'http://joe.example', html: WEAK_HTML, responseMs: 4200, now: NOW });
  assert.equal(weak.thin, true);
  assert.equal(weak.staleYear, 2019);
  assert.equal(weak.https, false);
});

test('lead intelligence: reasons, score, service, package and price for each presence class; always needs human approval', () => {
  const facebookOnly = assessLead({ presence: 'facebook_only', website: null });
  assert.deepEqual(facebookOnly.lead_reasons, ['FACEBOOK_ONLY']);
  assert.equal(facebookOnly.recommended_service, 'new_website');
  assert.equal(facebookOnly.recommended_package, 'website');
  assert.equal(facebookOnly.estimated_price_from, 550);
  assert.equal(facebookOnly.qualified, true);
  assert.equal(facebookOnly.human_approval_required, true);

  const none = assessLead({ presence: 'none', website: null });
  assert.deepEqual(none.lead_reasons, ['NO_WEBSITE']);

  const weak = assessLead({ presence: 'website_only', website: detectWebsiteSignals({ url: 'http://joe.example', html: WEAK_HTML, responseMs: 4200, now: NOW }), sicCodes: ['43320'] });
  assert.deepEqual(weak.lead_reasons, ['WEAK_WEBSITE', 'MOBILE_PROBLEM', 'SLOW_WEBSITE', 'NO_ANALYTICS', 'POOR_SEO', 'NO_LEAD_CAPTURE']);
  assert.equal(weak.recommended_service, 'website_rebuild');
  assert.equal(weak.recommended_package, 'rescue');
  assert.ok(weak.tidyrow_lead_score >= 90);

  const good = assessLead({ presence: 'website_facebook', website: detectWebsiteSignals({ url: 'https://bloom.example', html: GOOD_HTML, responseMs: 800, now: NOW }), sicCodes: ['96020'] });
  assert.deepEqual(good.lead_reasons, []);
  assert.equal(good.recommended_package, 'protect');
  assert.equal(good.recommended_service, 'care_plan');
  assert.equal(good.estimated_price_from, 249);
  assert.equal(good.qualified, false);

  const salonNoBooking = leadReasons({ presence: 'website_only', website: { ...detectWebsiteSignals({ url: 'https://bloom.example', html: GOOD_HTML, now: NOW }), booking: [] }, sicCodes: ['96020'] });
  assert.deepEqual(salonNoBooking, ['NO_BOOKING']);

  assert.equal(assessLead({ presence: 'facebook_only', website: null, active: false }).qualified, false, 'dissolved/inactive companies are not leads');
});

test('price is never from points alone: scope can lift the package above the quality band', () => {
  // Jakość strony 80 (Optimise £495), ale zakres prac SLOW+POOR_SEO = £650 → pakiet Growth £795.
  const site = { ...detectWebsiteSignals({ url: 'https://bloom.example', html: GOOD_HTML, now: NOW }), responseMs: 5000, seo: { title: true, metaDescription: false, h1: true, titleLength: 20 } };
  const lead = assessLead({ presence: 'website_only', website: site });
  assert.deepEqual(lead.lead_reasons, ['SLOW_WEBSITE', 'POOR_SEO']);
  assert.equal(lead.website_health, 70);
  assert.equal(packageForHealth(70).id, 'optimise');
  assert.equal(lead.recommended_package, 'growth');
  assert.equal(lead.estimated_price_from, 795);
});

test('package bands mirror the Tidyrow pricing engine', () => {
  assert.deepEqual(TIDYROW_PACKAGES.map((pkg) => [pkg.id, pkg.minScore, pkg.priceFromGbp]), [
    ['protect', 85, 249], ['optimise', 70, 495], ['growth', 55, 795], ['rebuild', 40, 995], ['rescue', 0, 1495],
  ]);
  assert.equal(packageForHealth(39).id, 'rescue');
  assert.equal(packageForHealth(40).id, 'rebuild');
  assert.equal(packageForHealth(85).id, 'protect');
});

// ------------------------------------------------------------------ Discovery v2: limity, STOP, wznowienie, brak outreach
function chPage(page: number, size: number): SourceRecord[] {
  return Array.from({ length: size }, (_, i) => sourceRecord({ source: 'companies_house', external_id: `SC${String(100000 + page * 1000 + i)}`, legal_name: `FIRM ${page}-${i} LTD`, postcode: 'EH1 1AA', evidence: ['CH: active'], confidence: 0.95 }, NOW));
}

test('discovery v2 job: validates limits, respects max_candidates and Brave budget, resumes from checkpoint, ends at HUMAN_APPROVAL', async () => {
  const spec: DiscoveryJobSpec = { segment: { label: 'salons', sicCodes: ['96020'] }, location: { city: 'Edinburgh' }, maxCandidates: 150, maxPages: 5, braveBudget: 3, dryRun: true };
  assert.deepEqual(validateJobSpec(spec), []);
  assert.ok(validateJobSpec({ ...spec, maxCandidates: 5000, braveBudget: 999, location: {} }).length >= 3);

  const pages = new Map([[0, chPage(0, 100)], [1, chPage(1, 100)], [2, chPage(2, 40)]]);
  const ch: SourceAdapter = { id: 'companies_house', kind: 'public_register', official: true, costPerCall: 0, status: () => ({ state: 'enabled' }), search: async (query) => pages.get(query.page ?? 0) ?? [] };
  let braveCalls = 0;
  const brave: SourceAdapter = {
    id: 'brave', kind: 'paid_search', official: true, costPerCall: 1, status: () => ({ state: 'enabled' }),
    search: async (query) => { braveCalls += 1; return [sourceRecord({ source: 'brave', external_id: `b${braveCalls}`, website: `https://${(query.name ?? 'x').toLowerCase().replace(/\W+/g, '')}.co.uk`, confidence: 0.3, cost_units: 1 }, NOW)]; },
  };
  // Meta zablokowane: brak Facebooka → klasa nieznana lub NO WEBSITE; nic nie jest wysyłane.
  const registry = new SourceRegistry().register(ch).register(brave).register(fake('meta', 0, 'blocked'));
  const saved: unknown[] = [];
  const first = await runDiscoveryJob({ ...spec, maxCandidates: 120 }, { registry, enrichSources: ['brave', 'meta'], saveCheckpoint: async (cp) => { saved.push(structuredClone(cp)); } });
  assert.equal(braveCalls, 3, 'Brave never exceeds the job budget');
  assert.equal(first.stop, 'brave_budget');
  assert.equal(first.checkpoint.nextPage, 1);
  assert.equal(first.checkpoint.candidates, 100);
  assert.ok(first.queued.every((item) => item.stage === 'HUMAN_APPROVAL' && item.lead.human_approval_required === true));
  assert.ok(saved.length >= 1);

  // Wznowienie bez Brave: kolejne strony, bez powtórzeń, zatrzymanie na max_candidates.
  const resumed = await runDiscoveryJob({ ...spec, maxCandidates: 120, braveBudget: 0 }, { registry, enrichSources: ['brave', 'meta'] }, first.checkpoint);
  assert.equal(braveCalls, 3, 'no Brave after resume with budget 0');
  assert.equal(resumed.stop, 'max_candidates');
  assert.equal(resumed.checkpoint.candidates, 120);
  assert.equal(new Set(resumed.checkpoint.processedKeys).size, 120, 'no duplicates across resume');

  const full = await runDiscoveryJob({ ...spec, braveBudget: 0, maxCandidates: 500 }, { registry, enrichSources: ['meta'] });
  assert.equal(full.stop, 'completed', 'short last page ends the job');
  assert.equal(full.checkpoint.candidates, 240);
});