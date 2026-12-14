import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { loadApprovedLeadsExport, stableFirmId } from './approved-leads-export.js';
import { loadCompany360Source } from './company360-source.js';
import { decideLead, LeadDecisionError, upsertLeads } from './lead-store.js';
import type { QueuedLead } from './discovery-v2.js';

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

function queued(key: string, name: string, ch: string, website: string | null, presence: 'website_only' | null, reasons: string[]): QueuedLead {
  return {
    stage: 'HUMAN_APPROVAL',
    business: { key, records: [], legal_name: name, trading_name: null, ch_number: ch, website, facebook: null, presence, potential_tidyrow_website_lead: !website, sources: ['companies_house', 'brave'] } as never,
    lead: { tidyrow_lead_score: 60, lead_reasons: reasons as never, recommended_service: website ? 'website_rebuild' : 'new_website', recommended_package: 'rescue', estimated_price_from: 1495, human_approval_required: true, qualified: true, basis: website ? 'homepage_signals' : 'presence_only', website_health: website ? 40 : null },
    findings: { website: website ? 'WEBSITE_FOUND' : 'WEBSITE_NOT_FOUND', facebook: 'FACEBOOK_NOT_CHECKED' },
  };
}

integration('E2E HUMAN_APPROVAL → Tidyrow import file: only human-approved leads, dedup by CH with LINKARO, build-only leads without audit, stable ids', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const marker = `EXP-${Date.now()}`;
  try {
    // Firma LINKARO z potwierdzoną stroną: lead z tym samym numerem CH nie może dać drugiego wpisu w Tidyrow.
    const existing = (await pool.query<{ company_number: string }>(
      `SELECT company_number FROM companies WHERE website_status = 'confirmed' AND company_number IS NOT NULL AND website IS NOT NULL LIMIT 1`,
    )).rows[0]!;
    const leads = [
      // Prawdziwa strona (do E2E z Tidyrow na kopii bazy); w LINKARO jej nie ma, więc lead jest nowy.
      queued(`${marker}:new`, `${marker} NEW SALON LTD`, 'SC900008', 'http://www.kelcor.fictional/', 'website_only', ['WEAK_WEBSITE', 'NO_ANALYTICS']),
      queued(`${marker}:dup`, `${marker} DUP LTD`, existing.company_number, `https://${marker.toLowerCase()}-zancor.fictional/`, null, ['NO_LEAD_CAPTURE']),
      queued(`${marker}:build`, `${marker} BUILD LTD`, 'SC900009', null, null, ['WEBSITE_NOT_FOUND']),
      queued(`${marker}:pending`, `${marker} PENDING LTD`, 'SC900010', `https://${marker.toLowerCase()}-obercor.fictional/`, 'website_only', ['NO_ANALYTICS']),
      queued(`${marker}:rejected`, `${marker} REJECTED LTD`, 'SC900011', `https://${marker.toLowerCase()}-quilcor.fictional/`, 'website_only', ['NO_ANALYTICS']),
    ];
    await upsertLeads(pool, leads, null);
    const ids = new Map((await pool.query<{ id: string; identity_key: string }>(`SELECT id, identity_key FROM lead_assessments WHERE identity_key LIKE $1`, [`${marker}:%`])).rows.map((row) => [row.identity_key, Number(row.id)]));
    await assert.rejects(decideLead(pool, ids.get(`${marker}:new`)!, { approve: true, decidedBy: 'n8n' }), LeadDecisionError, 'no automatic approval');
    for (const key of ['new', 'dup', 'build']) await decideLead(pool, ids.get(`${marker}:${key}`)!, { approve: true, decidedBy: 'Oskar' });
    await decideLead(pool, ids.get(`${marker}:rejected`)!, { approve: false, decidedBy: 'Oskar' });

    const result = await loadApprovedLeadsExport(pool);
    const mine = <T extends { name: string }>(items: T[]) => items.filter((item) => item.name.startsWith(marker));
    const audit = mine(result.audit);
    assert.equal(audit.length, 1, 'pending and rejected leads are never exported');
    const everything = JSON.stringify(result);
    assert.ok(!everything.includes(`${marker} PENDING`) && !everything.includes(`${marker} REJECTED`), 'pending/rejected never reach Tidyrow');
    assert.deepEqual([audit[0]!.lead.website_status, audit[0]!.lead.approved_by, audit[0]!.lead.sources], ['CONFIRMED', 'Oskar', ['companies_house', 'brave']]);
    assert.doesNotMatch(everything, /"(email|phone)"/, 'export carries no contact details');
    if (process.env.HANDOFF_EXPORT_OUT) {
      // E2E z Tidyrow: tylko leady z tego testu (prawdziwe dane bazy testowej się nie mieszają).
      const keep = <T extends { name?: string; lead?: { name: string } }>(items: T[]) => items.filter((item) => (item.name ?? item.lead!.name).startsWith(marker));
      writeFileSync(process.env.HANDOFF_EXPORT_OUT, JSON.stringify({
        version: 1, outreach: 'not_started', audit: keep(result.audit), websiteBuild: keep(result.websiteBuild), skipped: keep(result.skipped),
        file: result.file && { ...result.file, firms: result.file.firms.filter((item) => item.company_name.startsWith(marker)) },
      }));
    }
    assert.equal(audit[0]!.firm_id, stableFirmId(`${marker}:new`));
    assert.equal(audit[0]!.level, 'HIGH');
    assert.deepEqual(mine(result.skipped).map((item) => item.reason), ['in_linkaro_sync']);
    assert.deepEqual(mine(result.websiteBuild).map((item) => [item.package, item.price_from, item.reasons[0]]), [['rescue', 1495, 'WEBSITE_NOT_FOUND']]);
    const firm = result.file!.firms.find((item) => item.firm_id === audit[0]!.firm_id)!;
    assert.match(firm.firm_id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(firm.origin_source, 'growth_v2');
    assert.ok(firm.evidence.length <= 10 && firm.evidence.every((item) => item.length <= 200));
    assert.deepEqual((await loadApprovedLeadsExport(pool)).file, result.file, 'export is deterministic (idempotent import)');

    // Company 360 (strona LINKARO): wszystkie statusy akceptacji widoczne, firm_id leada zgodny z eksportem, odczyt w READ ONLY.
    const source = await loadCompany360Source(pool);
    const sourceLeads = source.leads.filter((lead) => String(lead.display_name).startsWith(marker));
    assert.deepEqual(sourceLeads.map((lead) => lead.approval_status).sort(), ['approved', 'approved', 'approved', 'pending', 'rejected']);
    assert.equal(sourceLeads.find((lead) => lead.identity_key === `${marker}:new`)!.tidyrow_firm_id, audit[0]!.firm_id);
    assert.ok(source.companies.length > 0 && Array.isArray(source.candidates) && typeof source.search_budget.brave_units === 'number');
  } finally {
    await pool.query(`DELETE FROM lead_assessments WHERE identity_key LIKE $1`, [`${marker}:%`]);
    await pool.end();
  }
});
