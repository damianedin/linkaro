import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertAddressedTo, DATA_SOURCE_NOTE, escapeHtml, LOGO_URL, NameCheckError, OutreachTemplateError, renderOutreachEmail, SITE_URL, templateFingerprint } from './email-template.js';
import { DEFAULT_SUBJECT, DEFAULT_TEMPLATE_CONTENT, type TemplateContent } from './template-content.js';

const input = {
  companyName: 'Acme & Sons Ltd',
  registerUrl: 'https://linkaro.co.uk/register?t=abc',
  unsubscribeUrl: 'https://linkaro.co.uk/unsubscribe/123',
  content: DEFAULT_TEMPLATE_CONTENT,
};

test('only the company name differs between recipients', () => {
  const a = renderOutreachEmail(input);
  const b = renderOutreachEmail({ ...input, companyName: 'Other Trading Co' });
  assert.equal(a.html.replace('Acme &amp; Sons Ltd', 'X'), b.html.replace('Other Trading Co', 'X'));
  assert.equal(a.text.replace('Acme & Sons Ltd', 'X'), b.text.replace('Other Trading Co', 'X'));
});

test('company name is HTML-escaped', () => {
  const r = renderOutreachEmail(input);
  assert.ok(r.html.includes('Hello Acme &amp; Sons Ltd,'));
  assert.ok(!r.html.includes('Hello Acme & Sons'));
});

test('logo uses the public HTTPS URL of the original file', () => {
  const r = renderOutreachEmail(input);
  assert.ok(r.html.includes(`src="${LOGO_URL}"`));
  assert.equal(LOGO_URL, 'https://linkaro.co.uk/assets/linkaro-logo.png');
  assert.ok(!r.html.includes('file:'));
});

test('subject comes from the template version', () => {
  assert.equal(renderOutreachEmail(input).subject, DEFAULT_SUBJECT);
  const custom: TemplateContent = { ...DEFAULT_TEMPLATE_CONTENT, subject: 'Custom subject' };
  assert.equal(renderOutreachEmail({ ...input, content: custom }).subject, 'Custom subject');
});

test('contains registration CTA and unsubscribe link', () => {
  const r = renderOutreachEmail(input);
  assert.ok(r.html.includes('href="https://linkaro.co.uk/register?t=abc"'));
  assert.ok(r.html.includes('href="https://linkaro.co.uk/unsubscribe/123"'));
  assert.ok(r.text.includes('https://linkaro.co.uk/unsubscribe/123'));
});

test('editable text is escaped in HTML and kept verbatim in text', () => {
  const content: TemplateContent = { ...DEFAULT_TEMPLATE_CONTENT, intro: 'Tom & Jerry "quotes" \'apostrophes\'' };
  const r = renderOutreachEmail({ ...input, content });
  assert.ok(r.html.includes('Tom &amp; Jerry &quot;quotes&quot; &#39;apostrophes&#39;'));
  assert.ok(r.text.includes('Tom & Jerry "quotes" \'apostrophes\''));
});

test('sign-off line breaks become <br> in HTML only', () => {
  const r = renderOutreachEmail(input);
  assert.ok(r.html.includes('Kind regards,<br>The LINKARO team'));
  assert.ok(r.text.includes('Kind regards,\nThe LINKARO team'));
});

test('default content carries no guaranteed results, prices or unconfirmed claims', () => {
  const r = renderOutreachEmail(input);
  for (const banned of ['guarantee', '£', 'free', 'per month', 'customers guaranteed', 'it\'s not']) {
    assert.ok(!r.text.toLowerCase().includes(banned.toLowerCase()), `found: ${banned}`);
  }
});

test('links must be HTTPS', () => {
  assert.throws(() => renderOutreachEmail({ ...input, registerUrl: 'http://linkaro.co.uk/register' }), OutreachTemplateError);
  assert.throws(() => renderOutreachEmail({ ...input, unsubscribeUrl: 'javascript:alert(1)' }), OutreachTemplateError);
});

test('company name with newline or excessive length is refused', () => {
  assert.throws(() => renderOutreachEmail({ ...input, companyName: 'A\nB' }), OutreachTemplateError);
  assert.throws(() => renderOutreachEmail({ ...input, companyName: 'x'.repeat(121) }), OutreachTemplateError);
});

test('escapeHtml covers the special characters', () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
});

test('template fingerprint is a SHA-256 hex digest and stable for the same content', () => {
  const first = templateFingerprint(DEFAULT_TEMPLATE_CONTENT);
  assert.equal(first, templateFingerprint(DEFAULT_TEMPLATE_CONTENT));
  assert.match(first, /^[0-9a-f]{64}$/);
});

test('any content change changes the fingerprint', () => {
  const base = templateFingerprint(DEFAULT_TEMPLATE_CONTENT);
  const changes: Partial<TemplateContent>[] = [
    { subject: 'Another subject' },
    { intro: 'Different intro text.' },
    { benefits: ['one benefit only;'] },
    { ctaLabel: 'Join now' },
    { signOff: 'Best wishes,\nThe team' },
  ];
  for (const change of changes) {
    assert.notEqual(templateFingerprint({ ...DEFAULT_TEMPLATE_CONTENT, ...change }), base, JSON.stringify(change));
  }
});

test('unsubscribe by e-mail: mailto only to the LINKARO address', () => {
  const mailto = 'mailto:info@linkaro.co.uk?subject=Unsubscribe%20abc';
  const r = renderOutreachEmail({ ...input, unsubscribeUrl: mailto });
  assert.ok(r.html.includes(`href="${mailto}"`));
  assert.ok(r.text.includes(mailto));
  assert.throws(() => renderOutreachEmail({ ...input, unsubscribeUrl: 'mailto:user77@obervex.fictional' }), OutreachTemplateError);
});

test('logo source: cid for sending, data PNG for preview, other schemes rejected', () => {
  assert.ok(renderOutreachEmail({ ...input, logoSrc: 'cid:linkaro-logo@linkaro.co.uk' }).html.includes('src="cid:linkaro-logo@linkaro.co.uk"'));
  assert.ok(renderOutreachEmail({ ...input, logoSrc: 'data:image/png;base64,AAAA' }).html.includes('src="data:image/png;base64,AAAA"'));
  assert.throws(() => renderOutreachEmail({ ...input, logoSrc: 'javascript:alert(1)' }), OutreachTemplateError);
  assert.throws(() => renderOutreachEmail({ ...input, logoSrc: 'http://linkaro.co.uk/logo.png' }), OutreachTemplateError);
});

test('footer is centred and shows e-mail and website on one line', () => {
  const r = renderOutreachEmail(input);
  const footerStart = r.html.indexOf(DATA_SOURCE_NOTE);
  const footerTd = r.html.slice(r.html.lastIndexOf('<td', footerStart), footerStart);
  assert.match(footerTd, /align="center"/);
  assert.match(footerTd, /text-align:center/);
  assert.match(r.html, /<p style="margin:0;"><a href="mailto:info@linkaro\.co\.uk"[^>]*>info@linkaro\.co\.uk<\/a>&nbsp;&nbsp;&middot;&nbsp;&nbsp;<a href="https:\/\/www\.linkaro\.co\.uk"[^>]*>www\.linkaro\.co\.uk<\/a><\/p>/);
  assert.ok(r.text.includes('info@linkaro.co.uk · www.linkaro.co.uk'));
});

test('default call-to-action and logo link go to www.linkaro.co.uk', () => {
  const r = renderOutreachEmail({ ...input, registerUrl: `${SITE_URL}/` });
  assert.equal(SITE_URL, 'https://www.linkaro.co.uk');
  assert.match(r.html, /class="cta-link" href="https:\/\/www\.linkaro\.co\.uk\/"/);
  assert.match(r.html, /<v:roundrect[^>]*href="https:\/\/www\.linkaro\.co\.uk\/"/);
});

test('background: cid or data JPEG, navy fallback without it, unsafe sources rejected', () => {
  const withBg = renderOutreachEmail({ ...input, backgroundSrc: 'cid:linkaro-background@linkaro.co.uk' }).html;
  assert.ok(withBg.includes("background-image:url('cid:linkaro-background@linkaro.co.uk')"));
  assert.ok(withBg.includes('<v:fill type="frame" src="cid:linkaro-background@linkaro.co.uk"'));
  assert.ok(renderOutreachEmail({ ...input, backgroundSrc: 'data:image/jpeg;base64,AAAA' }).html.includes("url('data:image/jpeg;base64,AAAA')"));
  const plain = renderOutreachEmail(input).html;
  assert.ok(!plain.includes('background-image:url('));
  assert.ok(plain.includes('bgcolor="#121a30"'));
  assert.throws(() => renderOutreachEmail({ ...input, backgroundSrc: "https://x.example/a.jpg') ;x" }), OutreachTemplateError);
  assert.throws(() => renderOutreachEmail({ ...input, backgroundSrc: 'javascript:alert(1)' }), OutreachTemplateError);
});

test('three different font families: heading, body and button', () => {
  const html = renderOutreachEmail(input).html;
  const fontOf = (marker: string): string => html.slice(html.indexOf(marker)).match(/font-family:([^;]+);/)?.[1] ?? "";
  const heading = fontOf('<h1');
  const body = fontOf('<p style="margin:0 0 20px;');
  const button = fontOf('class="cta-link"');
  assert.match(body, /Georgia/);
  assert.match(button, /Trebuchet MS/);
  assert.match(heading, /Segoe UI/);
  assert.equal(new Set([heading, body, button]).size, 3);
});

test('company name check passes for the addressee and blocks mismatches', () => {
  const r = renderOutreachEmail({ ...input, companyName: 'Smith & Sons <Ltd>' });
  assert.doesNotThrow(() => assertAddressedTo(r, 'Smith & Sons <Ltd>', input.content));
  assert.throws(() => assertAddressedTo(r, 'Other Company Ltd', input.content), NameCheckError);
  const unfilled = { ...r, text: r.text.replace('Smith & Sons <Ltd>', '{{company_name}}') };
  assert.throws(() => assertAddressedTo(unfilled, 'Smith & Sons <Ltd>', input.content), NameCheckError);
  const brokenHtml = { ...r, html: r.html.replace(/<h1\b[^>]*>[\s\S]*?<\/h1>/, '<h1>Hello,</h1>') };
  assert.throws(() => assertAddressedTo(brokenHtml, 'Smith & Sons <Ltd>', input.content), NameCheckError);
});

test('stopka nie przypisuje danych do rejestru Companies House', () => {
  const r = renderOutreachEmail(input);
  for (const body of [r.html, r.text]) {
    assert.ok(body.includes(DATA_SOURCE_NOTE));
    assert.doesNotMatch(body, /Companies House/);
  }
});
