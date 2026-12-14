import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outreachStatus, type OutreachFacts } from './outreach-state.js';

const base: OutreachFacts = {
  suppressed: false, replied: false, send: null, failedAttempts: 0, contactReady: true, channelEligible: true,
  approval: null, gatesOpen: false, autoEnabled: false,
};

test('stany: zgoda bez compliance nie planuje wysyłki; odpowiedź i wykluczenie mają pierwszeństwo', () => {
  assert.equal(outreachStatus(base), 'CONTACT_READY');
  assert.equal(outreachStatus({ ...base, approval: 'approved' }), 'APPROVED_FOR_CONTACT');
  assert.equal(outreachStatus({ ...base, approval: 'approved', gatesOpen: true, autoEnabled: true }), 'SCHEDULED');
  assert.equal(outreachStatus({ ...base, channelEligible: false, approval: 'approved' }), 'COMPLIANCE_REVIEW_REQUIRED');
  assert.equal(outreachStatus({ ...base, send: { status: 'sending', error: null, ageMinutes: 30 } }), 'DELIVERY_UNCERTAIN');
  assert.equal(outreachStatus({ ...base, send: { status: 'sending', error: 'NIEPEWNE: Timeout', ageMinutes: 0 } }), 'DELIVERY_UNCERTAIN');
  assert.equal(outreachStatus({ ...base, send: { status: 'sent', error: null, ageMinutes: 5 }, replied: true }), 'REPLIED');
  assert.equal(outreachStatus({ ...base, suppressed: true, approval: 'approved' }), 'SUPPRESSED');
});
