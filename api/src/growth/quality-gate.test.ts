import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDiscoveryJob, type DiscoveryDeps } from './discovery-v2.js';
import { qualityGate, type GatedCandidate } from './quality-gate.js';
import { SourceRegistry } from './sources/registry.js';
import { sourceRecord, type SourceAdapter, type SourceRecord } from './sources/types.js';

const NOW = new Date('2026-12-12T12:00:00Z');
const NONE = { email: null, phone: null, facebook: null, instagram: null, website: null, contactForm: false };

/** Przebieg: jedna firma z CH + to, co zwróciło źródło wzbogacenia (Brave/Meta symulowane). Bez sieci i bazy. */
async function run(extra: Partial<SourceRecord>[]) {
  const ch: SourceAdapter = {
    id: 'companies_house', kind: 'public_register', official: true, costPerCall: 0, status: () => ({ state: 'enabled' }),
    search: async () => [sourceRecord({ source: 'companies_house', external_id: 'SC900024', legal_name: 'GATE TEST LTD', postcode: 'EH1 1AA', evidence: ['CH: active'], confidence: 0.95 }, NOW)],
  };
  const brave: SourceAdapter = { id: 'brave', kind: 'paid_search', official: true, costPerCall: 0, status: () => ({ state: 'enabled' }), search: async () => [] };
  const meta: SourceAdapter = {
    id: 'meta', kind: 'platform_api', official: true, costPerCall: 0, status: () => ({ state: 'enabled' }),
    search: async () => extra.map((fields, i) => sourceRecord({ source: 'meta', external_id: `p-${i}`, trading_name: 'GATE TEST LTD', postcode: 'EH1 1AA', confidence: 0.8, ...fields } as SourceRecord, NOW)),
  };
  const registry = new SourceRegistry().register(ch).register(brave).register(meta);
  const gated: GatedCandidate[] = [];
  const deps: DiscoveryDeps = { registry, enrichSources: ['brave', 'meta'], now: () => NOW, persist: async (_leads, _checkpoint, page) => { gated.push(...page); } };
  const result = await runDiscoveryJob({ segment: { label: 'test', sicCodes: ['96020'] }, location: { city: 'Edinburgh' }, maxCandidates: 1, maxPages: 1, braveBudget: 1, dryRun: false }, deps);
  return { result, gated };
}

test('gate rule: any channel accepts; a website alone needs enrichment; nothing is rejected', () => {
  assert.equal(qualityGate(NONE), 'NO_ACTIONABLE_CONTACT');
  assert.equal(qualityGate({ ...NONE, website: 'https://x.example' }), 'NEEDS_ENRICHMENT');
  assert.equal(qualityGate({ ...NONE, identityConflict: true }), 'HUMAN_REVIEW');
  for (const channel of ['email', 'phone', 'facebook', 'instagram'] as const) assert.equal(qualityGate({ ...NONE, [channel]: 'x' }), 'ACCEPT');
  assert.equal(qualityGate({ ...NONE, website: 'https://x.example', contactForm: true }), 'ACCEPT');
});

test('A: Companies House only, no website and no contact → no lead, only a light fingerprint', async () => {
  const { result, gated } = await run([]);
  assert.equal(result.queued.length, 0);
  assert.equal(result.stages.rejected_no_contact, 1);
  assert.deepEqual(gated.map((g) => [g.identity_key.length > 0, g.outcome]), [[true, 'NO_ACTIONABLE_CONTACT']]);
});

test('B and D: the same candidate is accepted as soon as a source supplies an e-mail', async () => {
  assert.equal((await run([])).result.queued.length, 0);
  const { result, gated } = await run([{ email: 'hello@gate-test.example' }]);
  assert.equal(result.queued.length, 1);
  assert.equal(gated.length, 0);
});

test('C: no website but an official Facebook page → accepted as a new website opportunity', async () => {
  const { result } = await run([{ facebook: 'https://facebook.com/gatetest' }]);
  assert.equal(result.queued.length, 1);
  assert.equal(result.queued[0]!.lead.recommended_package, 'website');
});

test('E: conflicting company numbers → human review, records not merged, nothing saved as a lead', async () => {
  const { result, gated } = await run([{ facebook: 'https://facebook.com/gatetest' }, { facebook: 'https://facebook.com/gatetest', evidence: ['CH SC900040'] }]);
  assert.ok(result.conflicts.length > 0);
  assert.equal(result.queued.length, 0);
  assert.equal(gated[0]?.outcome, 'HUMAN_REVIEW');
});
