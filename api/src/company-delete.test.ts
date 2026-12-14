import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockersFrom, describeBlockers, isDeleteConfirmed, type DeletionBlockerKey } from './company-delete.js';

const EMPTY: Record<DeletionBlockerKey, number> = {
  outreach_sends: 0,
  outreach_followups: 0,
  inbox_messages: 0,
  contact_suppressions: 0,
  company_contact_history: 0,
  company_registrations: 0,
  duplicate_candidates: 0,
};

test('confirmation requires the exact company name, ignoring surrounding spaces only', () => {
  assert.equal(isDeleteConfirmed('Acme Ltd', 'Acme Ltd'), true);
  assert.equal(isDeleteConfirmed('  Acme Ltd  ', 'Acme Ltd'), true);
  assert.equal(isDeleteConfirmed('acme ltd', 'Acme Ltd'), false);
  assert.equal(isDeleteConfirmed('Acme', 'Acme Ltd'), false);
  assert.equal(isDeleteConfirmed('', 'Acme Ltd'), false);
  assert.equal(isDeleteConfirmed('   ', '   '), false);
});

test('no blockers when every history table is empty', () => {
  assert.deepEqual(blockersFrom(EMPTY), []);
});

test('only non-zero counts become blockers, in a stable order', () => {
  const blockers = blockersFrom({ ...EMPTY, outreach_sends: 2, company_contact_history: 1 });
  assert.deepEqual(
    blockers.map((blocker) => [blocker.key, blocker.count]),
    [
      ['outreach_sends', 2],
      ['company_contact_history', 1],
    ],
  );
  assert.equal(describeBlockers(blockers), 'wysyłki e-mail (2), historia zmian kontaktu (1)');
});
