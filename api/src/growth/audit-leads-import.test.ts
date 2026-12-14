import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertWritable, assessAuditProposal, auditLeadFileSchema } from './audit-leads-import.js';

const signals = {
  reachable: true, https: true, responseMs: 400, htmlBytes: 0, mobileViewport: false, analytics: [],
  seo: { title: true, metaDescription: false, h1: true, titleLength: 30 }, leadCapture: false, booking: [], thin: true, staleYear: null,
};
const proposal = {
  identity_key: 'ch:SC900001', company_id: null, candidate_id: null, display_name: 'Test Ltd', ch_number: 'SC900001',
  website: 'https://talbren.fictional/', facebook: null, presence_class: 'website_only' as const, signals,
  audit: { firm_id: 'f1', audit_id: 1, score: 40, grade: 'D', date: '2026-12-10', status: 'ok' }, sources: ['tidyrow:audit'],
};

test('audit leads: zapis tylko na mala_test* bez zgody właściciela', () => {
  assert.throws(() => assertWritable('mala_baza', false), /mala_test/);
  assert.doesNotThrow(() => assertWritable('mala_test_growth', false));
  assert.doesNotThrow(() => assertWritable('mala_baza', true));
});

test('audit leads: ocena z tego samego assessLead, zawsze wymaga akceptacji człowieka', () => {
  const lead = assessAuditProposal(proposal);
  assert.equal(lead.human_approval_required, true);
  assert.ok(lead.lead_reasons.includes('WEAK_WEBSITE'));
  assert.ok(lead.lead_reasons.includes('MOBILE_PROBLEM'));
  assert.equal(lead.basis, 'homepage_signals');
});

test('audit leads: plik z niebezpiecznym adresem albo złym kluczem jest odrzucany', () => {
  const file = (p: object) => ({ version: 1, kind: 'tidyrow_audit_lead_signals', generated_at: 'x', proposals: [{ ...proposal, ...p }] });
  assert.ok(auditLeadFileSchema.safeParse(file({})).success);
  assert.equal(auditLeadFileSchema.safeParse(file({ website: 'javascript:alert(1)' })).success, false);
  assert.equal(auditLeadFileSchema.safeParse(file({ identity_key: 'bad key' })).success, false);
});
