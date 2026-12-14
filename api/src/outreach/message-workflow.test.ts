import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateEligibility, type EligibilityFacts } from './message-workflow.js';

const eligible: EligibilityFacts = {
  companyStatus: 'approved',
  source: 'companies_house',
  email: 'contact@corvex.fictional',
  verificationStatus: 'verified',
  contactHold: false,
  suppressed: false,
};

test('a fully verified, approved company is eligible', () => {
  assert.deepEqual(evaluateEligibility(eligible), { eligible: true, blockers: [] });
});

test('fixture company is never eligible', () => {
  assert.ok(evaluateEligibility({ ...eligible, source: 'fixture' }).blockers.includes('fixture_source'));
});

test('company that is not approved is not eligible', () => {
  assert.ok(evaluateEligibility({ ...eligible, companyStatus: 'pending' }).blockers.includes('company_not_approved'));
});

test('missing or unverified e-mail blocks preview', () => {
  assert.ok(evaluateEligibility({ ...eligible, email: null }).blockers.includes('no_email'));
  assert.ok(evaluateEligibility({ ...eligible, verificationStatus: 'needs_review' }).blockers.includes('email_not_verified'));
});

test('contact hold and suppression each block', () => {
  assert.ok(evaluateEligibility({ ...eligible, contactHold: true }).blockers.includes('contact_hold'));
  assert.ok(evaluateEligibility({ ...eligible, suppressed: true }).blockers.includes('suppressed'));
});

test('several blockers are all reported', () => {
  const r = evaluateEligibility({ ...eligible, suppressed: true, contactHold: true });
  assert.equal(r.eligible, false);
  assert.equal(r.blockers.length, 2);
});

test('an eligible company is refused when the e-mail is suppressed, even if it is approved', () => {
  assert.deepEqual(evaluateEligibility({ ...eligible, suppressed: true }).blockers, ['suppressed']);
});
