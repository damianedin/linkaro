import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PIPELINE_STAGES, PipelineError, advance, canContact, initialState, type PipelineState } from './pipeline.js';
import { ClaimError, assertTransition, checkCode, claimantMatchesOfficer, emailMatchesDomain, issueCode, validateOwnerUpdate } from './claims.js';
import { planTidyrowHandoff } from './tidyrow-handoff.js';
import { buildIdentityReport } from './identity.js';

const AT = '2026-12-10T09:00:00Z';

function walkTo(stage: (typeof PIPELINE_STAGES)[number]): PipelineState {
  let state = initialState();
  for (const next of PIPELINE_STAGES.slice(1, PIPELINE_STAGES.indexOf(stage) + 1)) state = advance(state, next, { actor: 'system', at: AT });
  return state;
}

test('pipeline moves one stage at a time and cannot skip HUMAN_APPROVAL', () => {
  assert.throws(() => advance(initialState(), 'VERIFY', { actor: 'system', at: AT }), PipelineError);
  assert.throws(() => advance(walkTo('PRICE'), 'OUTREACH', { actor: 'system', at: AT }), PipelineError);
  assert.equal(walkTo('HUMAN_APPROVAL').stage, 'HUMAN_APPROVAL');
});

test('OUTREACH requires a human decision; system actors are refused', () => {
  const waiting = walkTo('HUMAN_APPROVAL');
  assert.throws(() => advance(waiting, 'OUTREACH', { actor: 'owner', at: AT }), /decyzji człowieka/);
  assert.throws(() => advance(waiting, 'OUTREACH', { actor: 'n8n', at: AT, approval: { approvedBy: 'n8n', approvedAt: AT } }), /systemu/);
  const approved = advance(waiting, 'OUTREACH', { actor: 'owner', at: AT, approval: { approvedBy: 'owner', approvedAt: AT } });
  assert.equal(canContact(approved), true);
  assert.equal(canContact(waiting), false);
});

test('ON_HOLD returns only to the stage it left; REJECTED is final and needs a reason', () => {
  const held = advance(walkTo('SCORE'), 'ON_HOLD', { actor: 'owner', at: AT, reason: 'czeka na dane' });
  assert.throws(() => advance(held, 'PRICE', { actor: 'owner', at: AT }), PipelineError);
  assert.equal(advance(held, 'SCORE', { actor: 'owner', at: AT }).stage, 'SCORE');
  assert.throws(() => advance(walkTo('VERIFY'), 'REJECTED', { actor: 'owner', at: AT }), /powodu/);
  const rejected = advance(walkTo('VERIFY'), 'REJECTED', { actor: 'owner', at: AT, reason: 'nieaktywna' });
  assert.throws(() => advance(rejected, 'DEDUPLICATE', { actor: 'owner', at: AT }), PipelineError);
});

test('claim transitions: approval and rejection only by a human, no way back from final states', () => {
  assert.doesNotThrow(() => assertTransition('submitted', 'verification_pending', { human: false }));
  assert.throws(() => assertTransition('verified', 'approved', { human: false }), ClaimError);
  assert.doesNotThrow(() => assertTransition('verified', 'approved', { human: true }));
  assert.throws(() => assertTransition('submitted', 'approved', { human: true }), ClaimError);
  assert.throws(() => assertTransition('approved', 'withdrawn', { human: true }), ClaimError);
});

test('claim codes: stored hashed, expire, lock after attempts, reject malformed input', () => {
  const now = new Date(AT);
  const issued = issueCode(now);
  assert.match(issued.codeHash, /^[0-9a-f]{64}$/);
  assert.notEqual(issued.codeHash, issued.code);
  const base = { codeHash: issued.codeHash, expiresAt: issued.expiresAt, attempts: 0, now };
  assert.equal(checkCode({ ...base, code: issued.code }), 'ok');
  assert.equal(checkCode({ ...base, code: issued.code === '000000' ? '900039' : '000000' }), 'wrong');
  assert.equal(checkCode({ ...base, code: '12ab56' }), 'wrong');
  assert.equal(checkCode({ ...base, code: issued.code, now: new Date(issued.expiresAt.getTime() + 1) }), 'expired');
  assert.equal(checkCode({ ...base, code: issued.code, attempts: 5 }), 'locked');
});

test('claim verification helpers: company domain only, officer name match, safe owner updates', () => {
  assert.equal(emailMatchesDomain('user59@talbren.fictional', 'www.talbren.fictional'), true);
  assert.equal(emailMatchesDomain('user60@mail.talbren.fictional', 'talbren.fictional'), true);
  assert.equal(emailMatchesDomain('user61@mirtal.fictional', 'talbren.fictional'), false);
  assert.equal(emailMatchesDomain('owner@example.com', null), false);
  assert.equal(claimantMatchesOfficer('Jane Smith', ['SMITH, Jane Mary']), true);
  assert.equal(claimantMatchesOfficer('Jane Smith', ['SMITH, John']), false);
  assert.equal(claimantMatchesOfficer('Smith', ['SMITH, Jane']), false);
  assert.deepEqual(validateOwnerUpdate('website', ' https://talbren.fictional '), { field: 'website', value: 'https://talbren.fictional' });
  assert.throws(() => validateOwnerUpdate('website', 'javascript:alert(1)'), ClaimError);
  assert.throws(() => validateOwnerUpdate('facebook_url', 'https://evil.example/acme'), ClaimError);
  assert.throws(() => validateOwnerUpdate('description', '<script>x</script>'), ClaimError);
  assert.throws(() => validateOwnerUpdate('company_number', '123'), ClaimError);
});

test('handoff plan: candidate-keyed Tidyrow firm becomes alias_needed, not a second firm', () => {
  const company = { id: 'c1', name: 'taltal Ltd', company_number: '01234567', domain: 'taltal.fictional' };
  const candidate = { id: 'k1', name: 'taltal Ltd', company_number: '01234567', promoted_company_id: null, status: 'unconfirmed_site' };
  const firms = [
    { firm_id: 'k1', company_name: 'taltal Ltd', website: 'https://taltal.fictional/', origin: 'local_verified' },
    { firm_id: 'c3', company_name: 'Existing', website: 'https://vextal.fictional', origin: 'linkaro' },
    { firm_id: 'x9', company_name: 'Other', website: 'https://rostal.fictional', origin: 'local_verified' },
  ];
  const identities = buildIdentityReport({ companies: [company], candidates: [candidate], tidyrowFirms: firms });
  const plan = planTidyrowHandoff({
    companies: [
      { id: 'c1', name: 'taltal Ltd', website: 'https://taltal.fictional', website_status: 'confirmed' },
      { id: 'c2', name: 'Fresh Ltd', website: 'https://duntal.fictional', website_status: 'probable' },
      { id: 'c3', name: 'Existing', website: 'https://vextal.fictional', website_status: 'confirmed' },
      { id: 'c4', name: 'Shared Ltd', website: 'https://www.rostal.fictional', website_status: 'confirmed' },
      { id: 'c5', name: 'No Site Ltd', website: null, website_status: 'not_found' },
    ],
    tidyrowFirms: firms,
    identities,
  });
  assert.deepEqual(plan.items.map((i) => [i.companyId, i.action]), [
    ['c1', 'alias_needed'], ['c2', 'sync_will_add'], ['c3', 'in_tidyrow'], ['c4', 'duplicate_domain'], ['c5', 'not_eligible'],
  ]);
  assert.deepEqual(plan.items[0]!.tidyrowFirmIds, ['k1']);
});
