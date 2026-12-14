import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OutreachTemplateError } from './email-template.js';
import { BANNED_PHRASES } from './template-content.js';
import { renderClaimEmail, type ClaimVariant } from './claim-email-variants.js';

const VARIANTS: ClaimVariant[] = ['A', 'B', 'C'];
const input = {
  companyName: 'Acme & <Sons> Ltd',
  category: 'Plumbing & Heating',
  city: 'Manchester',
  website: 'https://www.mirbren.fictional/',
  facebookUrl: 'https://www.facebook.com/acme',
  claimUrl: 'https://linkaro.co.uk/claim/abc',
  unsubscribeUrl: 'https://linkaro.co.uk/unsubscribe/abc',
  postalAddress: '1 Test Street, London',
};

for (const v of VARIANTS) {
  test(`variant ${v}: escapes company name and contains the claim link`, () => {
    const r = renderClaimEmail(v, input);
    assert.ok(r.html.includes('Acme &amp; &lt;Sons&gt; Ltd'));
    assert.ok(!r.html.includes('<Sons>'));
    assert.ok(r.html.includes('href="https://linkaro.co.uk/claim/abc"'));
    assert.ok(r.text.includes('https://linkaro.co.uk/claim/abc'));
    assert.ok(r.subject.includes('Acme & <Sons> Ltd'));
  });

  test(`variant ${v}: footer carries data source, address and unsubscribe`, () => {
    const r = renderClaimEmail(v, input);
    for (const part of [r.html, r.text]) {
      assert.ok(part.includes('publicly available business information'));
      assert.ok(part.includes('1 Test Street, London'));
      assert.ok(part.includes('https://linkaro.co.uk/unsubscribe/abc'));
      assert.ok(part.includes('UK Business Directory'));
    }
  });

  test(`variant ${v}: no placeholders, remote fonts or sales wording`, () => {
    const r = renderClaimEmail(v, input);
    const all = `${r.subject}\n${r.html}\n${r.text}`.toLowerCase();
    assert.ok(!/\{\{[^}]*\}\}/.test(all));
    assert.ok(!all.includes('fonts.googleapis'));
    for (const phrase of [...BANNED_PHRASES, 'special offer', 'limited time', 'join today', 'register']) {
      assert.ok(!r.text.toLowerCase().includes(phrase), `${v}: ${phrase}`);
    }
  });

  test(`variant ${v}: optional rows disappear without empty labels`, () => {
    const r = renderClaimEmail(v, { ...input, category: null, website: '', facebookUrl: undefined, city: null });
    assert.ok(!r.text.includes('Website:'));
    assert.ok(!r.text.includes('Facebook:'));
    assert.ok(!r.text.includes('Category:'));
    assert.ok(!r.html.includes('>Website<'));
  });
}

test('rejects non-HTTPS claim links, foreign facebook hosts and missing sender address', () => {
  assert.throws(() => renderClaimEmail('A', { ...input, claimUrl: 'http://linkaro.co.uk/claim/x' }), OutreachTemplateError);
  assert.throws(() => renderClaimEmail('A', { ...input, facebookUrl: 'https://evil.example/acme' }), OutreachTemplateError);
  assert.throws(() => renderClaimEmail('A', { ...input, postalAddress: ' ' }), OutreachTemplateError);
  assert.throws(() => renderClaimEmail('A', { ...input, companyName: 'Bad\nName' }), OutreachTemplateError);
});

test('website and facebook are shown as plain host text, not links', () => {
  const r = renderClaimEmail('A', input);
  assert.ok(!r.html.includes('href="https://www.mirbren.fictional'));
  assert.ok(r.text.includes('Website: mirbren.fictional'));
  assert.ok(r.text.includes('Facebook: facebook.com/acme'));
});
