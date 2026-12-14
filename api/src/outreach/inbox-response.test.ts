import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prepareResponse, replySubject, reviewDraft, type DraftIntent } from './inbox-response.js';
import type { Intent } from './inbox-intent.js';

const SUBJECT = 'Re: LINKARO website';
const OPPORTUNITY = { url: 'https://www.mirbren.fictional', issues: ['the page has no meta description'] };
const SALES_INTENTS: DraftIntent[] = ['INTERESTED', 'WEBSITE_INTERESTED', 'AUDIT_INTERESTED', 'PRICE_QUESTION', 'QUESTION', 'CALL_REQUEST'];

test('INTERESTED, pytanie, cena i prośba o rozmowę dają szkic, który przechodzi review', () => {
  for (const intent of SALES_INTENTS) {
    const draft = prepareResponse({ intent, subject: SUBJECT });
    assert.ok(draft, `${intent} powinien mieć szkic`);
    assert.equal(reviewDraft(draft).status, 'READY_FOR_DAMIAN', `${intent}: ${reviewDraft(draft).issues.join('; ')}`);
  }
});

test('PRICE_QUESTION nie podaje kwoty; QUESTION zostawia uwagę dla właściciela', () => {
  const price = prepareResponse({ intent: 'PRICE_QUESTION', subject: SUBJECT });
  assert.ok(price);
  assert.doesNotMatch(price.body, /[£$€]\s?\d/);
  const question = prepareResponse({ intent: 'QUESTION', subject: SUBJECT });
  assert.ok(question);
  assert.ok(question.notes.some((note) => note.includes('właściciela')));
});

test('HAS_WEBSITE_ALREADY bez zweryfikowanej okazji nie ma szkicu (brak ogólnej oferty strony)', () => {
  assert.equal(prepareResponse({ intent: 'HAS_WEBSITE_ALREADY', subject: SUBJECT, opportunity: null }), null);
});

test('HAS_WEBSITE_ALREADY z okazją używa tylko adresu z wiadomości i przechodzi review', () => {
  const draft = prepareResponse({ intent: 'HAS_WEBSITE_ALREADY', subject: SUBJECT, opportunity: OPPORTUNITY });
  assert.ok(draft);
  assert.ok(draft.body.includes(new URL(OPPORTUNITY.url).hostname));
  assert.equal(reviewDraft(draft, [OPPORTUNITY.url]).status, 'READY_FOR_DAMIAN');
  assert.equal(reviewDraft(draft).status, 'BLOCKED', 'adres spoza dozwolonej listy musi blokować');
});

test('NOT_INTERESTED, DO_NOT_CONTACT, UNCERTAIN i odpowiedzi automatyczne nie mają szkicu sprzedażowego', () => {
  const none: Intent[] = ['NOT_INTERESTED', 'DO_NOT_CONTACT', 'UNCERTAIN', 'BOUNCE', 'OUT_OF_OFFICE', 'WRONG_RECIPIENT'];
  for (const intent of none) assert.equal(prepareResponse({ intent, subject: SUBJECT }), null, intent);
});

test('review blokuje wykrzykniki, amerykańską pisownię, obietnice, kwoty i obce adresy', () => {
  const base = { intent: 'INTERESTED' as const, subject: SUBJECT, notes: [] };
  const body = 'Hello,\n\nThis is a free, guaranteed offer for your color scheme at £50! See https://evil.example for details, a short call would be a good next step for both of us here.\n\nKind regards,\nOskar\nLINKARO';
  const issues = reviewDraft({ ...base, body }).issues.join(' | ');
  assert.match(issues, /Wykrzyknik/);
  assert.match(issues, /amerykańska/);
  assert.match(issues, /obietnice/);
  assert.match(issues, /Kwota|kwota/);
  assert.match(issues, /https:\/\/evil\.example/);
});

test('temat odpowiedzi ma jeden prefiks Re:', () => {
  assert.equal(replySubject('Re: Re: hello'), 'Re: hello');
  assert.equal(replySubject('AW: hello'), 'Re: hello');
  assert.equal(replySubject(''), 'Re: your reply');
});
