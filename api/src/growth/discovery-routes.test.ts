import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import pg from 'pg';
import { loadLinkaroByCompanyNumber, registerDiscoveryRoutes } from './discovery-routes.js';
import { mapLinkaroCompany } from './sources/adapters.js';
import { SourceRegistry } from './sources/registry.js';
import { sourceRecord, type SourceAdapter } from './sources/types.js';

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;
const NOW = new Date('2026-12-10T12:00:00Z');

integration('discovery v2 over HTTP on the test copy: one active run, Brave refused without ledger, leads queued for human approval, decisions never overwritten', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const marker = `E2E-${Date.now()}`;
  // Źródło listy: 3 firmy; jedna z Facebookiem bez strony (FACEBOOK ONLY → lead), Meta „sprawdzone”.
  const ch: SourceAdapter = {
    id: 'companies_house', kind: 'public_register', official: true, costPerCall: 0, status: () => ({ state: 'enabled' }),
    // Opóźnienie: pierwszy przebieg musi być aktywny w chwili drugiego POST (inaczej wyścig w teście „jeden aktywny”).
    search: async () => { await new Promise((resolve) => setTimeout(resolve, 250)); return [0, 1, 2].map((i) => sourceRecord({ source: 'companies_house', external_id: `SC${String(10000 + (Date.now() % 90000))}${i}`, legal_name: `${marker} FIRM ${i} LTD`, postcode: 'EH1 1AA', evidence: ['CH: active'], confidence: 0.95 }, NOW)); },
  };
  const meta: SourceAdapter = {
    id: 'meta', kind: 'platform_api', official: true, costPerCall: 0, status: () => ({ state: 'enabled' }),
    search: async (query) => (query.name?.endsWith('0 LTD') ? [sourceRecord({ source: 'meta', external_id: `p-${query.companyNumber}`, trading_name: query.name, facebook: `https://facebook.com/${query.companyNumber}`, confidence: 0.7 }, NOW)] : []),
  };
  const registry = new SourceRegistry().register(ch).register(meta);
  const app = Fastify();
  registerDiscoveryRoutes(app, pool, { admin: async () => undefined }, { environment: { registry, enrichSources: ['meta'], braveAvailable: false, placesBudget: 0 }, fetcher: { fetchHtml: async () => ({ ok: false, reason: 'network' }) } });
  await app.ready();
  const spec = { segment: { label: 'test', sicCodes: ['96020'] }, location: { city: 'Edinburgh' }, maxCandidates: 10, maxPages: 2, braveBudget: 0, dryRun: false };
  try {
    await pool.query(`UPDATE discovery_v2_runs SET status = 'stopped' WHERE status IN ('queued','running')`);
    const brave = await app.inject({ method: 'POST', url: '/api/growth/discovery/runs', payload: { spec: { ...spec, braveBudget: 5 }, requested_by: 'Oskar' } });
    assert.equal(brave.statusCode, 409, 'Brave without the persistent ledger is refused');

    const started = await app.inject({ method: 'POST', url: '/api/growth/discovery/runs', payload: { spec, requested_by: 'Oskar' } });
    assert.equal(started.statusCode, 202);
    const second = await app.inject({ method: 'POST', url: '/api/growth/discovery/runs', payload: { spec, requested_by: 'Oskar' } });
    assert.equal(second.statusCode, 409, 'only one active run');

    let run: { status: string; stop_reason: string } | undefined;
    for (let i = 0; i < 50 && run?.status !== 'stopped'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      run = (await pool.query(`SELECT status, stop_reason FROM discovery_v2_runs WHERE id = $1`, [started.json().run_id])).rows[0];
    }
    assert.equal(run?.status, 'stopped');
    assert.equal(run?.stop_reason, 'completed');

    const queue = (await app.inject({ method: 'GET', url: '/api/growth/leads' })).json();
    const mine = queue.items.filter((item: { display_name: string }) => item.display_name?.startsWith(marker));
    // B3: strona FB bez linku do WWW to jeden dowód → WEBSITE_NOT_FOUND (presence UNKNOWN), nie FACEBOOK ONLY;
    // firmy bez wyszukiwania strony (WEBSITE_NOT_CHECKED) nie są leadami.
    assert.equal(mine.length, 1);
    assert.equal(mine[0].presence_class, null);
    assert.equal(mine[0].potential_tidyrow_website_lead, true);
    assert.deepEqual(mine[0].lead_reasons, ['WEBSITE_NOT_FOUND']);
    assert.ok(mine[0].human_approval_required && mine[0].approval_status === 'pending');

    const bySystem = await app.inject({ method: 'POST', url: `/api/growth/leads/${mine[0].id}/decision`, payload: { approve: true, decided_by: 'n8n' } });
    assert.equal(bySystem.statusCode, 409, 'system actor cannot approve');
    const human = await app.inject({ method: 'POST', url: `/api/growth/leads/${mine[0].id}/decision`, payload: { approve: false, decided_by: 'Oskar' } });
    assert.equal(human.json().outreach, 'not_started');

    // Ponowna ocena tej samej tożsamości nie nadpisuje decyzji człowieka.
    const { upsertLeads } = await import('./lead-store.js');
    const row = (await pool.query(`SELECT identity_key FROM lead_assessments WHERE id = $1`, [mine[0].id])).rows[0];
    const res = await upsertLeads(pool, [{ stage: 'HUMAN_APPROVAL', business: { key: row.identity_key, records: [], legal_name: 'X', trading_name: null, ch_number: null, website: null, facebook: null, presence: 'facebook_only', potential_tidyrow_website_lead: true, sources: [] } as never, lead: { tidyrow_lead_score: 99, lead_reasons: ['FACEBOOK_ONLY'], recommended_service: 'new_website', recommended_package: 'rescue', estimated_price_from: 1495, human_approval_required: true, qualified: true, basis: 'presence_only', website_health: 0 }, findings: { website: 'WEBSITE_NOT_FOUND', facebook: 'FACEBOOK_FOUND' } }], null);
    assert.deepEqual(res, { inserted: 0, updated: 0, keptDecided: 1 });
    const kept = (await pool.query(`SELECT approval_status, tidyrow_lead_score FROM lead_assessments WHERE id = $1`, [mine[0].id])).rows[0];
    assert.equal(kept.approval_status, 'rejected');
    assert.notEqual(kept.tidyrow_lead_score, 99);

    // Dry-run: zero zapisów w kolejce leadów, podgląd w rekordzie przebiegu.
    const leadsBefore = Number((await pool.query(`SELECT count(*) AS n FROM lead_assessments`)).rows[0].n);
    const dry = await app.inject({ method: 'POST', url: '/api/growth/discovery/runs', payload: { spec: { ...spec, dryRun: true }, requested_by: 'Oskar' } });
    assert.equal(dry.statusCode, 202);
    let dryRun: { status: string; stages: { dryRunQueued: number; preview: Array<{ score: number; package: string }> } } | undefined;
    for (let i = 0; i < 50 && dryRun?.status !== 'stopped'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      dryRun = (await pool.query(`SELECT status, stages FROM discovery_v2_runs WHERE id = $1`, [dry.json().run_id])).rows[0];
    }
    assert.equal(dryRun?.status, 'stopped');
    assert.equal(Number((await pool.query(`SELECT count(*) AS n FROM lead_assessments`)).rows[0].n), leadsBefore, 'dry-run writes no leads');
    assert.equal(dryRun?.stages.dryRunQueued, 1);
    assert.equal(dryRun?.stages.preview.length, 1);
    const summary = (dryRun!.stages as unknown as { summary: { processed: number; presence: Record<string, number>; websiteFinding: Record<string, number>; facebookFinding: Record<string, number>; needsExternalSearch: number } }).summary;
    assert.equal(summary.processed, 3, 'summary covers every processed firm, not only qualified ones');
    assert.equal(summary.presence.unknown, 3);
    assert.deepEqual(summary.websiteFinding, { WEBSITE_FOUND: 0, WEBSITE_NOT_FOUND: 1, NO_WEBSITE_CONFIRMED: 0, WEBSITE_NOT_CHECKED: 2 });
    assert.deepEqual(summary.facebookFinding, { FACEBOOK_FOUND: 1, FACEBOOK_NOT_FOUND: 2, FACEBOOK_NOT_CHECKED: 0 });
    assert.equal(summary.needsExternalSearch, 2);
  } finally {
    await pool.query(`DELETE FROM lead_assessments WHERE display_name LIKE $1`, [`${marker}%`]).catch(() => undefined);
    await app.close();
    await pool.end();
  }
});

integration('linkaro lookup query matches the real companies schema (B2 regression: no address column) and carries facebook_url', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    assert.deepEqual(await loadLinkaroByCompanyNumber(pool, 'SC000000'), []);
  } finally {
    await pool.end();
  }
  const record = mapLinkaroCompany({ id: 'c1', name: 'X LTD', company_number: 'SC900001', website: null, email: null, phone: null, postcode: null, city: null, facebook_url: 'https://www.facebook.com/xltd' }, NOW);
  assert.equal(record.facebook, 'https://www.facebook.com/xltd');
  assert.equal(record.website, null);
});

test('B3 presence rule: Brave found nothing = WEBSITE_NOT_FOUND (lead, unknown presence), never NO WEBSITE; directories are not a website', async () => {
  const { assessPresence } = await import('./presence.js');
  const { assessLead } = await import('./lead-intelligence.js');
  const { mapBraveHits } = await import('./sources/adapters.js');
  const braveOnly = assessPresence({ websiteConfirmed: false, websiteCandidate: false, noWebsite: new Set(['web_search']), facebookFound: false, facebookChecked: false });
  assert.deepEqual(braveOnly, { website: 'WEBSITE_NOT_FOUND', facebook: 'FACEBOOK_NOT_CHECKED', presence: null, potential_tidyrow_website_lead: true });
  const lead = assessLead({ presence: null, website: null, websiteFinding: braveOnly.website, active: true });
  assert.deepEqual(lead.lead_reasons, ['WEBSITE_NOT_FOUND']);
  assert.equal(lead.qualified, true);
  assert.equal(lead.human_approval_required, true);
  assert.ok(lead.tidyrow_lead_score < assessLead({ presence: 'none', website: null, active: true }).tidyrow_lead_score, 'weaker than confirmed NO_WEBSITE');
  const twoKinds = assessPresence({ websiteConfirmed: false, websiteCandidate: false, noWebsite: new Set(['web_search', 'places']), facebookFound: false, facebookChecked: true });
  assert.equal(twoKinds.website, 'NO_WEBSITE_CONFIRMED');
  assert.equal(twoKinds.presence, 'none');
  const hits = mapBraveHits([{ url: 'https://www.yell.com/biz/x' }, { url: 'https://www.fresha.com/a/x' }, { url: 'https://www.facebook.com/xsalon' }], 'X Salon Edinburgh', NOW);
  assert.equal(hits.filter((record) => record.website).length, 0, 'listing/booking pages are not an own website');
  assert.equal(hits.filter((record) => record.facebook).length, 1);
});


test('Brave URL is verified by evidence-scorer before Lead Intelligence: own site CONFIRMED and assessed, foreign site REJECT → WEBSITE_NOT_FOUND', async () => {
  const { runDiscoveryJob } = await import('./discovery-v2.js');
  const { websiteVerifierWith } = await import('./discovery-routes.js');
  const firms = [
    { ch: 'SC900015', name: 'SPARCOR LTD', site: 'https://sparcor.fictional/' },
    { ch: 'SC900016', name: 'BRIGHT NAILS EDINBURGH LTD', site: 'https://randomsalon.example/' },
  ];
  const ch: SourceAdapter = {
    id: 'companies_house', kind: 'public_register', official: true, costPerCall: 0, status: () => ({ state: 'enabled' }),
    search: async () => firms.map((firm) => sourceRecord({ source: 'companies_house', external_id: firm.ch, legal_name: firm.name, postcode: 'EH1 1AA', city: 'Edinburgh', evidence: ['CH: active'], confidence: 0.95 }, NOW)),
  };
  const brave: SourceAdapter = {
    id: 'brave', kind: 'paid_search', official: true, costPerCall: 1, status: () => ({ state: 'enabled' }),
    search: async (query) => [sourceRecord({ source: 'brave', external_id: query.name!, website: firms.find((firm) => firm.ch === query.companyNumber)!.site, confidence: 0.3, cost_units: 1 }, NOW)],
  };
  const pages: Record<string, string> = {
    'https://sparcor.fictional/': '<html><head><title>sparcor Edinburgh</title><meta name="viewport" content="width=device-width"></head><body><h1>sparcor</h1><a href="mailto:hello@sparcor.fictional">Email us</a><footer>sparcor Ltd, registered in Scotland, company number SC900015. 1 High Street, Edinburgh EH1 1AA</footer></body></html>',
    'https://randomsalon.example/': '<html><head><title>Totally Different ulmros Glasgow</title></head><body><h1>Different ulmros</h1><p>Glasgow G1 1AA</p></body></html>',
  };
  const verifyWebsite = websiteVerifierWith(async (home) => ({ pages: pages[home] ? [{ url: home, html: pages[home]! }] : [], homeFailure: null }));
  const result = await runDiscoveryJob(
    { segment: { label: 't', sicCodes: ['96020'] }, location: { city: 'Edinburgh' }, maxCandidates: 2, maxPages: 1, braveBudget: 2, dryRun: true },
    { registry: new SourceRegistry().register(ch).register(brave), enrichSources: ['brave'], verifyWebsite },
  );
  assert.deepEqual(result.summary.verification, { CONFIRMED: 1, PROBABLE: 0, REVIEW: 0, REJECT: 1, none: 0 });
  assert.deepEqual(result.summary.websiteFinding, { WEBSITE_FOUND: 1, WEBSITE_NOT_FOUND: 1, NO_WEBSITE_CONFIRMED: 0, WEBSITE_NOT_CHECKED: 0 });
  const own = result.queued.find((item) => item.business.ch_number === 'SC900015');
  assert.equal(own?.business.presence, 'website_only');
  assert.equal(own?.lead.basis, 'homepage_signals', 'quality assessed only from the verified site');
  assert.ok(own?.lead.lead_reasons.includes('NO_ANALYTICS'));
  const foreign = result.queued.find((item) => item.business.ch_number === 'SC900016');
  // Odrzucony adres nie jest stroną firmy, a bez żadnego kontaktu firma nie przechodzi bramki jakości.
  assert.equal(foreign, undefined);
  assert.equal(result.stages.rejected_no_contact, 1);
});
