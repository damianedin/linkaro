import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TEMPLATE_CONTENT,
  fillGreeting,
  parseTemplateContent,
  TEMPLATE_LIMITS,
  TemplateContentError,
  type TemplateContent,
} from './template-content.js';

const valid = (): Record<string, unknown> => ({ ...DEFAULT_TEMPLATE_CONTENT, benefits: [...DEFAULT_TEMPLATE_CONTENT.benefits] });

function issuesOf(input: unknown): string[] {
  try {
    parseTemplateContent(input);
  } catch (error) {
    assert.ok(error instanceof TemplateContentError);
    return error.issues.map((issue) => issue.field);
  }
  return [];
}

test('the default content is valid and round-trips unchanged', () => {
  assert.deepEqual(parseTemplateContent(DEFAULT_TEMPLATE_CONTENT), DEFAULT_TEMPLATE_CONTENT);
});

test('surrounding whitespace is trimmed', () => {
  const parsed = parseTemplateContent({ ...valid(), intro: '   Hello there.   ' });
  assert.equal(parsed.intro, 'Hello there.');
});

test('greeting must contain exactly one company-name placeholder', () => {
  assert.deepEqual(issuesOf({ ...valid(), greeting: 'Hello there,' }), ['greeting']);
  assert.ok(issuesOf({ ...valid(), greeting: 'Hi {{company_name}} and {{company_name}},' }).includes('greeting'));
});

test('unknown template tokens are refused in every field', () => {
  assert.deepEqual(issuesOf({ ...valid(), greeting: 'Hi {{company_name}} {{token}}' }), ['greeting']);
  assert.deepEqual(issuesOf({ ...valid(), closing: 'Visit {{unsubscribe_token}}' }), ['closing']);
  assert.deepEqual(issuesOf({ ...valid(), subject: '{{company_name}} news' }), ['subject']);
});

test('HTML markup is refused in plain-text fields', () => {
  assert.deepEqual(issuesOf({ ...valid(), intro: '<b>bold</b>' }), ['intro']);
  assert.deepEqual(issuesOf({ ...valid(), signOff: 'Team <script>' }), ['signOff']);
});

test('line breaks are refused everywhere except the sign-off', () => {
  assert.deepEqual(issuesOf({ ...valid(), intro: 'Line one\nLine two' }), ['intro']);
  assert.deepEqual(issuesOf({ ...valid(), subject: 'Subject\nBcc: x@example.com' }), ['subject']);
  assert.deepEqual(issuesOf({ ...valid(), signOff: 'Kind regards,\nThe team' }), []);
});

test('banned claims (guarantees, prices, free offers) are refused', () => {
  for (const phrase of ['Guaranteed results', 'Totally free', '£49 per month', 'risk-free trial']) {
    assert.deepEqual(issuesOf({ ...valid(), intro: phrase }), ['intro'], phrase);
  }
});

test('benefit list must hold between 1 and 8 entries', () => {
  assert.deepEqual(issuesOf({ ...valid(), benefits: [] }), ['benefits']);
  assert.deepEqual(issuesOf({ ...valid(), benefits: Array.from({ length: 9 }, (_, i) => `item ${i}`) }), ['benefits']);
  assert.deepEqual(issuesOf({ ...valid(), benefits: ['only one'] }), []);
});

test('field length limits are enforced', () => {
  assert.deepEqual(issuesOf({ ...valid(), subject: 'x'.repeat(TEMPLATE_LIMITS.subject + 1) }), ['subject']);
  assert.deepEqual(issuesOf({ ...valid(), ctaLabel: 'x'.repeat(TEMPLATE_LIMITS.ctaLabel + 1) }), ['ctaLabel']);
  assert.deepEqual(issuesOf({ ...valid(), intro: 'x'.repeat(TEMPLATE_LIMITS.intro) }), []);
});

test('missing or non-object input is refused with issues, not a crash', () => {
  assert.ok(issuesOf(undefined).length > 0);
  assert.ok(issuesOf('text').length > 0);
});

test('fillGreeting substitutes the company name once', () => {
  assert.equal(fillGreeting('Hello {{company_name}},', 'Acme Ltd'), 'Hello Acme Ltd,');
});

test('TemplateContent type keeps the editable fields that the layout depends on', () => {
  const keys: (keyof TemplateContent)[] = ['subject', 'greeting', 'intro', 'benefitsLead', 'benefits', 'closing', 'ctaLabel', 'signOff'];
  assert.deepEqual(Object.keys(DEFAULT_TEMPLATE_CONTENT).sort(), [...keys].sort());
});
