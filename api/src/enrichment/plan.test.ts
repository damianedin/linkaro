import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCompanyUpdate, type EmailFinding, type SiteFinding } from './plan.js';

const site: SiteFinding = { url: 'https://sparbren.fictional/', domain: 'sparbren.fictional', level: 'confirmed' };
const empty = { website: null, domain: null, email: null };
const general: EmailFinding = { email: 'info@sparbren.fictional', kind: 'general', sourcePageUrl: 'https://sparbren.fictional/contact', mxStatus: 'ok' };
const personal: EmailFinding = { email: 'user39@sparbren.fictional', kind: 'personal', sourcePageUrl: 'https://sparbren.fictional/team', mxStatus: 'ok' };

const probableSite: SiteFinding = { url: 'https://mirval.fictional/', domain: 'mirval.fictional', level: 'probable' };

test('probable site never writes website, domain or email, even with usable addresses', () => {
  const plan = planCompanyUpdate(empty, probableSite, [general, personal]);
  assert.equal(plan.websiteStatus, 'probable');
  assert.equal(plan.setWebsite, null);
  assert.equal(plan.setDomain, null);
  assert.equal(plan.setEmail, null);
  assert.deepEqual(plan.conflicts, []);
});

test('probable site does not overwrite or conflict with existing contact fields', () => {
  const plan = planCompanyUpdate({ website: null, domain: 'corval.fictional', email: 'user40@corval.fictional' }, probableSite, [general]);
  assert.equal(plan.setWebsite, null);
  assert.equal(plan.setEmail, null);
  assert.deepEqual(plan.conflicts, []);
});

test('fills empty website, domain and email; never sets verification', () => {
  const plan = planCompanyUpdate(empty, site, [personal, general]);
  assert.equal(plan.websiteStatus, 'confirmed');
  assert.deepEqual(plan.setWebsite, { website: site.url, domain: site.domain });
  assert.deepEqual(plan.setEmail, { email: general.email, sourcePageUrl: general.sourcePageUrl });
  assert.deepEqual(plan.conflicts, []);
});

test('prefers a general mailbox with working MX and skips addresses whose domain has no MX', () => {
  const noMx: EmailFinding = { email: 'sales@sparbren.fictional', kind: 'general', sourcePageUrl: 'x', mxStatus: 'missing' };
  assert.equal(planCompanyUpdate(empty, site, [noMx, personal]).setEmail?.email, personal.email);
  assert.equal(planCompanyUpdate(empty, site, [noMx]).setEmail, null);
});

test('existing email is never overwritten; a different address becomes a conflict', () => {
  const plan = planCompanyUpdate({ ...empty, email: 'user41@sparbren.fictional' }, site, [general]);
  assert.equal(plan.setEmail, null);
  assert.deepEqual(plan.conflicts, [
    { field: 'email', existing: 'user41@sparbren.fictional', incoming: general.email, sourceUrl: general.sourcePageUrl },
  ]);
});

test('same email in different case is not a conflict', () => {
  const plan = planCompanyUpdate({ ...empty, email: 'info@sparbren.fictional' }, site, [general]);
  assert.deepEqual(plan.conflicts, []);
});

test('an existing website on another domain is a conflict and is not replaced', () => {
  const plan = planCompanyUpdate({ website: 'https://old.talval.fictional/', domain: 'old.talval.fictional', email: null }, site, []);
  assert.equal(plan.websiteStatus, 'conflict');
  assert.equal(plan.setWebsite, null);
  assert.equal(plan.conflicts[0]?.field, 'domain');
});

test('no site means not_found and no website write', () => {
  const plan = planCompanyUpdate(empty, null, []);
  assert.equal(plan.websiteStatus, 'not_found');
  assert.equal(plan.setWebsite, null);
  assert.equal(plan.setEmail, null);
});
