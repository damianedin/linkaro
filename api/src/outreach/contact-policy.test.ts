import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateContactability, type ContactFacts } from './contact-policy.js';

const contactable: ContactFacts = {
  exists: true,
  sourceCode: 'companies_house',
  status: 'approved',
  verificationStatus: 'verified',
  contactHold: false,
  suppressed: false,
  hasEmail: true,
  legalRulesApproved: true,
};

test('evaluateContactability allows only approved, verified, non-held, non-suppressed companies', () => {
  assert.equal(evaluateContactability(contactable), null);
});

test('evaluateContactability blocks missing companies and synthetic fixture data first', () => {
  assert.equal(evaluateContactability({ ...contactable, exists: false }), 'not_found');
  assert.equal(evaluateContactability({ ...contactable, sourceCode: 'fixture' }), 'fixture_source');
  assert.equal(evaluateContactability({ ...contactable, sourceCode: 'fixture', suppressed: true }), 'fixture_source');
});

test('evaluateContactability hard-blocks everything while legal rules are not approved', () => {
  assert.equal(evaluateContactability({ ...contactable, legalRulesApproved: false }), 'legal_rules_not_approved');
  assert.equal(evaluateContactability({ ...contactable, legalRulesApproved: false, suppressed: true }), 'legal_rules_not_approved');
});

test('evaluateContactability blocks suppressed and held companies before status checks', () => {
  assert.equal(evaluateContactability({ ...contactable, suppressed: true, contactHold: true }), 'suppressed');
  assert.equal(evaluateContactability({ ...contactable, contactHold: true }), 'contact_hold');
});

test('evaluateContactability requires approval, a verified email and verification', () => {
  assert.equal(evaluateContactability({ ...contactable, status: 'pending' }), 'not_approved');
  assert.equal(evaluateContactability({ ...contactable, hasEmail: false }), 'no_verified_email');
  assert.equal(evaluateContactability({ ...contactable, verificationStatus: 'needs_review' }), 'not_verified');
  assert.equal(evaluateContactability({ ...contactable, verificationStatus: null }), 'not_verified');
});
