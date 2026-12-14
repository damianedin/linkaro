import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewSendBlockers, sendReadinessBlockers } from './manual-send.js';

const READY = { outreachEnabled: true, complianceReviewed: true,
  legalRulesApproved: true,
  smtpConfigured: true,
  smtpSecretPresent: true,
  publicUrlSet: true,
  hasActiveTemplate: true,
};

test('gotowość: wszystko ustawione → brak przeszkód', () => {
  assert.deepEqual(sendReadinessBlockers(READY), []);
});

test('obecna konfiguracja LINKARO blokuje wysyłkę bramką prawną i brakami', () => {
  const blockers = sendReadinessBlockers({ ...READY, legalRulesApproved: false, smtpConfigured: false, smtpSecretPresent: false, publicUrlSet: false, hasActiveTemplate: false });
  assert.deepEqual(blockers, ['legal_gate', 'smtp_not_configured', 'public_url_missing', 'no_active_template']);
});

test('brak sekretu przy skonfigurowanym SMTP jest osobną przeszkodą', () => {
  assert.deepEqual(sendReadinessBlockers({ ...READY, smtpSecretPresent: false }), ['smtp_secret_missing']);
});

test('vornvex niekwalifikująca się, brak ustawień lub szkic szablonu są blokadami', () => {
  assert.deepEqual(previewSendBlockers({ eligible: true, missingSettings: [], templateDraft: false }), []);
  assert.deepEqual(previewSendBlockers({ eligible: false, missingSettings: [], templateDraft: false }), ['not_eligible']);
  assert.deepEqual(previewSendBlockers({ eligible: true, missingSettings: ['PUBLIC_API_BASE_URL'], templateDraft: false }), ['settings_missing']);
  assert.deepEqual(previewSendBlockers({ eligible: true, missingSettings: [], templateDraft: true }), ['no_active_template']);
});
