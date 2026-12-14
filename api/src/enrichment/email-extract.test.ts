import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyEmail,
  collectRawEmails,
  decodeCloudflareEmail,
  extractSiteEmails,
  isLikelyRealAddress,
  isValidEmailSyntax,
  isSiteDomainEmail,
} from './email-extract.js';

test('extracts addresses from mailto links, visible text and entity-encoded text', () => {
  const html = `<html><body><a href="mailto:info@sparbren.fictional?subject=hi">Email</a>
    <p>Call us or write to sales&#64;sparbren.fictional.</p><script>var x = "user17@sparbren.fictional";</script></body></html>`;
  const found = collectRawEmails(html);
  assert.ok(found.includes('info@sparbren.fictional'));
  assert.ok(found.includes('sales@sparbren.fictional'));
  assert.ok(!found.includes('user17@sparbren.fictional'), 'script content is ignored');
});

test('decodes Cloudflare data-cfemail obfuscation without guessing', () => {
  // key 0x42; "user19@treybren.fictional" -> bytes XOR 0x42
  const key = 0x42;
  const encoded = [...'contact@dunbren.fictional'].map((c) => (c.charCodeAt(0) ^ key).toString(16).padStart(2, '0')).join('');
  const html = `<a class="__cf_email__" data-cfemail="${key.toString(16).padStart(2, '0')}${encoded}">[email&#160;protected]</a>`;
  assert.equal(decodeCloudflareEmail(`${key.toString(16).padStart(2, '0')}${encoded}`), 'contact@dunbren.fictional');
  assert.ok(collectRawEmails(html).includes('contact@dunbren.fictional'));
});

test('syntax check rejects malformed addresses', () => {
  assert.equal(isValidEmailSyntax('info@dunbren.fictional'), true);
  assert.equal(isValidEmailSyntax('info@@dunbren.fictional'), false);
  assert.equal(isValidEmailSyntax('info@clean'), false);
  assert.equal(isValidEmailSyntax('.user22@dunbren.fictional'), false);
  assert.equal(isValidEmailSyntax('user23..user23@dunbren.fictional'), false);
  assert.equal(isValidEmailSyntax('info@-dunbren.fictional'), false);
  assert.equal(isValidEmailSyntax('info@clean.c0m'), false);
});

test('false positives are dropped: image names, example and tracking domains, no-reply', () => {
  assert.equal(isLikelyRealAddress('logo@2x.png'), false);
  assert.equal(isLikelyRealAddress('me@example.com'), false);
  assert.equal(isLikelyRealAddress('user25@sentry.io'), false);
  assert.equal(isLikelyRealAddress('noreply@dunbren.fictional'), false);
  assert.equal(isLikelyRealAddress('info@dunbren.fictional'), true);
});

test('classifies general mailboxes and treats named addresses as personal', () => {
  assert.equal(classifyEmail('info@dunbren.fictional'), 'general');
  assert.equal(classifyEmail('bookings@dunbren.fictional'), 'general');
  assert.equal(classifyEmail('user28.user28@dunbren.fictional'), 'personal');
  assert.equal(classifyEmail('user29.user29@dunbren.fictional'), 'personal');
});

test('only addresses on the verified site domain (or its subdomains) are kept', () => {
  assert.equal(isSiteDomainEmail('info@dunbren.fictional', 'dunbren.fictional'), true);
  assert.equal(isSiteDomainEmail('info@mail.dunbren.fictional', 'dunbren.fictional'), true);
  assert.equal(isSiteDomainEmail('user31@ulmbren.fictional', 'dunbren.fictional'), false);
  assert.equal(isSiteDomainEmail('user32@vornbren.fictional', 'dunbren.fictional'), false);
});

test('extractSiteEmails returns only validated, same-domain addresses with source page and kind', () => {
  const html = `<a href="mailto:info@dunbren.fictional">x</a> user33.user33@dunbren.fictional
    web design by user15@quilbren.fictional and logo@2x.png and broken@clean`;
  const result = extractSiteEmails(html, 'https://dunbren.fictional/contact', 'dunbren.fictional');
  assert.deepEqual(
    result.map((r) => [r.email, r.kind, r.sourcePageUrl]).sort(),
    [
      ['info@dunbren.fictional', 'general', 'https://dunbren.fictional/contact'],
      ['user33.user33@dunbren.fictional', 'personal', 'https://dunbren.fictional/contact'],
    ],
  );
});
