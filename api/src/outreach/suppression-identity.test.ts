import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DNC_VIEW_REASONS,
  DO_NOT_CONTACT_REASONS,
  RECORD_IDENTITY_SQL,
  doNotContactSql,
  identityMatchSql,
  isDoNotContactReason,
  manualHoldSql,
} from './suppression-identity.js';

test('blokada obejmuje wypis, skargę i blokadę ręczną, ale nie bounce, test właściciela ani zamkniętą okazję', () => {
  assert.deepEqual([...DO_NOT_CONTACT_REASONS], ['unsubscribed', 'complaint', 'manual_hold']);
  assert.equal(isDoNotContactReason('unsubscribed'), true);
  assert.equal(isDoNotContactReason('bounce'), false);
  assert.equal(isDoNotContactReason('internal_test'), false);
  assert.equal(isDoNotContactReason('not_interested'), false);
});

test('widok NIE KONTAKTOWAĆ obejmuje tylko wypis i skargę, a nie blokadę ręczną', () => {
  assert.deepEqual([...DNC_VIEW_REASONS], ['unsubscribed', 'complaint']);
  const sql = doNotContactSql('');
  assert.match(sql, /contact_suppressions cs WHERE cs\.reason IN \('unsubscribed', 'complaint'\)/);
  assert.doesNotMatch(sql, /manual_hold/);
  assert.match(sql, /si\.reason IN \('unsubscribed', 'complaint'\)/);
  assert.doesNotMatch(sql, /outreach_opportunity_closures/);
  assert.doesNotMatch(sql, /internal_test|bounce/);
});

test('widok WSTRZYMANE RĘCZNIE to blokada ręczna wykluczona z NIE KONTAKTOWAĆ', () => {
  const sql = manualHoldSql('');
  assert.match(sql, /cs\.reason = 'manual_hold'/);
  assert.match(sql, /si\.reason IN \('manual_hold'\)/);
  assert.match(sql, /AND NOT \(/);
  assert.match(sql, /si\.reason IN \('unsubscribed', 'complaint'\)/);
});

test('pełne dopasowanie blokady nie ma filtra powodów (zachowanie bramek bez zmian)', () => {
  assert.doesNotMatch(identityMatchSql('a.'), /si\.reason IN/);
});

test('dopasowanie tożsamości używa numeru, domeny bez dostawców poczty i nazwy z kodem pocztowym', () => {
  const sql = identityMatchSql('a.');
  assert.match(sql, /a\.company_number IN/);
  assert.match(sql, /identity_domain\(a\.domain\) IN/);
  assert.match(sql, /\(a\.name_norm, a\.postcode_outward\) IN/);
  assert.match(sql, /identity_facebook\(a\.facebook_url\)/);
  assert.match(sql, /split_part\(a\.email, '@', 2\)/);
});

test('zapis tożsamości zachowuje rekord po firmie i nie nadpisuje istniejącego', () => {
  assert.match(RECORD_IDENTITY_SQL, /ON CONFLICT \(company_id\) DO NOTHING/);
  assert.match(RECORD_IDENTITY_SQL, /identity_domain\(c\.domain\)/);
});
