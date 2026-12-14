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
    <p>Call us or write to sales&#64;sparbren.fictional.</p><script>var x = "user18@sparbren.fictional";</script></body></html>`;
  const found = collectRawEmails(html);
  assert.ok(found.includes('info@sparbren.fictional'));
  assert.ok(found.includes('sales@sparbren.fictional'));
  assert.ok(!found.includes('user18@sparbren.fictional'), 'script content is ignored');
});

test('decodes Cloudflare data-cfemail obfuscation without guessing', () => {
  // key 0x42; "user20@treybren.fictional" -> bytes XOR 0x42
  const key = 0x42;
  const encoded = [...'contact@corbren.fictional'].map((c) => (c.charCodeAt(0) ^ key).toString(16).padStart(2, '0')).join('');
  const html = `<a class="__cf_email__" data-cfemail="${key.toString(16).padStart(2, '0')}${encoded}">[email&#160;protected]</a>`;
  assert.equal(decodeCloudflareEmail(`${key.toString(16).padStart(2, '0')}${encoded}`), 'contact@corbren.fictional');
  assert.ok(collectRawEmails(html).includes('contact@corbren.fictional'));
});

test('syntax check rejects malformed addresses', () => {
  assert.equal(isValidEmailSyntax('info@corbren.fictional'), true);
  assert.equal(isValidEmailSyntax('info@@corbren.fictional'), false);
  assert.equal(isValidEmailSyntax('info@clean'), false);
  assert.equal(isValidEmailSyntax('.user23@corbren.fictional'), false);
  assert.equal(isValidEmailSyntax('user24..user24@corbren.fictional'), false);
  assert.equal(isValidEmailSyntax('info@-corbren.fictional'), false);
  assert.equal(isValidEmailSyntax('info@clean.c0m'), false);
});

test('false positives are dropped: image names, example and tracking domains, no-reply', () => {
  assert.equal(isLikelyRealAddress('logo@2x.png'), false);
  assert.equal(isLikelyRealAddress('me@example.com'), false);
  assert.equal(isLikelyRealAddress('user26@sentry.io'), false);
  assert.equal(isLikelyRealAddress('noreply@corbren.fictional'), false);
  assert.equal(isLikelyRealAddress('info@corbren.fictional'), true);
});

test('classifies general mailboxes and treats named addresses as personal', () => {
  assert.equal(classifyEmail('info@corbren.fictional'), 'general');
  assert.equal(classifyEmail('bookings@corbren.fictional'), 'general');
  assert.equal(classifyEmail('user29.user29@corbren.fictional'), 'personal');
  assert.equal(classifyEmail('user30.user30@corbren.fictional'), 'personal');
});

test('only addresses on the verified site domain (or its subdomains) are kept', () => {
  assert.equal(isSiteDomainEmail('info@corbren.fictional', 'corbren.fictional'), true);
  assert.equal(isSiteDomainEmail('info@mail.corbren.fictional', 'corbren.fictional'), true);
  assert.equal(isSiteDomainEmail('user32@ulmbren.fictional', 'corbren.fictional'), false);
  assert.equal(isSiteDomainEmail('user33@vornbren.fictional', 'corbren.fictional'), false);
});

test('extractSiteEmails returns only validated, same-domain addresses with source page and kind', () => {
  const html = `<a href="mailto:info@corbren.fictional">x</a> user34.user34@corbren.fictional
    web design by user16@quilbren.fictional and logo@2x.png and broken@clean`;
  const result = extractSiteEmails(html, 'https://corbren.fictional/contact', 'corbren.fictional');
  assert.deepEqual(
    result.map((r) => [r.email, r.kind, r.sourcePageUrl]).sort(),
    [
      ['info@corbren.fictional', 'general', 'https://corbren.fictional/contact'],
      ['user34.user34@corbren.fictional', 'personal', 'https://corbren.fictional/contact'],
    ],
  );
});
