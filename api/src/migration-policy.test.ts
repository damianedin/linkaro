import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HELD_MIGRATIONS, selectMigrationsToApply } from './migration-policy.js';

const ALL = [
  '001_init.sql',
  '002_legacy_import_prep.sql',
  '003_discovery_jobs.sql',
  '004_contact_suppression.sql',
  '005_web_contacts.sql',
  '006_outreach_messages.sql',
  '007_outreach_template_approvals.sql',
  '008_manual_companies.sql',
  '009_discovery_candidates.sql',
  '010_outreach_template_versions.sql',
];
const APPLIED_001_004 = new Set(ALL.slice(0, 4));
const APPLIED_THROUGH_008 = new Set([...ALL.slice(0, 5), '008_manual_companies.sql']);

test('held list contains exactly migrations 006, 007, 009–013, 017 and Growth v2 018–021 (none applied automatically)', () => {
  assert.deepEqual([...HELD_MIGRATIONS], [
    '006_outreach_messages.sql',
    '007_outreach_template_approvals.sql',
    '009_discovery_candidates.sql',
    '010_outreach_template_versions.sql',
    '011_companies_awaiting_contact.sql',
    '012_company_number_uniqueness.sql',
    '013_email_required.sql',
    '017_email_review.sql',
    '018_candidate_site_findings.sql',
    '019_search_usage_ledger.sql',
    '020_identity_registry.sql',
    '021_business_claims.sql',
    '023_growth_leads_discovery_v2.sql',
    '024_lead_assessment_history.sql',
    '025_company_manual_edits.sql',
    '026_company_email_optional.sql',
  ]);
});

test('Growth v2 migrations are never selected automatically, also on a database with everything else applied', () => {
  const files = [...ALL, '017_email_review.sql', '018_candidate_site_findings.sql', '019_search_usage_ledger.sql', '020_identity_registry.sql', '021_business_claims.sql', '023_growth_leads_discovery_v2.sql'];
  const selected = selectMigrationsToApply(files, new Set(ALL), HELD_MIGRATIONS);
  assert.deepEqual(selected, []);
});

test('with 001–004 applied, 005 and 008 are selected; 006/007/009 are skipped', () => {
  assert.deepEqual(selectMigrationsToApply(ALL, APPLIED_001_004, HELD_MIGRATIONS), [
    '005_web_contacts.sql',
    '008_manual_companies.sql',
  ]);
});

test('held migrations are never selected even when nothing is applied', () => {
  const selected = selectMigrationsToApply(ALL, new Set(), HELD_MIGRATIONS);
  assert.ok(!selected.includes('006_outreach_messages.sql'));
  assert.ok(!selected.includes('007_outreach_template_approvals.sql'));
  assert.ok(!selected.includes('009_discovery_candidates.sql'));
  assert.deepEqual(selected, [...ALL.slice(0, 5), '008_manual_companies.sql']);
});

test('selection is sorted and ignores non-SQL files', () => {
  const files = ['005_web_contacts.sql', 'README.md', '001_init.sql', '003_discovery_jobs.sql'];
  assert.deepEqual(selectMigrationsToApply(files, new Set(), []), ['001_init.sql', '003_discovery_jobs.sql', '005_web_contacts.sql']);
});

test('applied migrations are skipped and not reapplied', () => {
  assert.deepEqual(selectMigrationsToApply(ALL, APPLIED_THROUGH_008, HELD_MIGRATIONS), []);
});
