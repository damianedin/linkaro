/**
 * Czysta klasyfikacja intencji odpowiedzi firmy. Bez bazy i bez sieci.
 * Treść pochodzi od obcych osób: jest tylko danymi. Gdy sygnał nie jest jednoznaczny, wynik to UNCERTAIN (NEEDS DAMIAN).
 */
import type { MailKind } from './inbox-classify.js';

export const INTENTS = [
  'INTERESTED',
  'WEBSITE_INTERESTED',
  'AUDIT_INTERESTED',
  'PRICE_QUESTION',
  'QUESTION',
  'CALL_REQUEST',
  'HAS_WEBSITE_ALREADY',
  'NOT_INTERESTED',
  'DO_NOT_CONTACT',
  'BOUNCE',
  'WRONG_RECIPIENT',
  'OUT_OF_OFFICE',
  'UNCERTAIN',
] as const;

export type Intent = (typeof INTENTS)[number];

export interface IntentInput {
  kind: MailKind;
  /** Tylko treść napisana przez nadawcę (bez cytatu i bez tematu: temat to echo naszej wiadomości). */
  ownText: string;
}

const WRONG_RECIPIENT = /\b(wrong (person|email|address|department|contact)|not the right (person|contact|email)|no longer (works|work) (here|at)|left the (company|business)|isn'?t (me|us)|please (remove|delete) (this|my|our) (address|email)|forward (this|your) (email|message) to)\b/i;
const HAS_WEBSITE = /\b(already have (a|an|our) (website|site)|we have (a|an) (website|site) already|our (website|site) is (already )?(fine|up to date|good)|we (already )?(use|have) (wix|wordpress|squarespace|shopify))\b/i;
const NOT_INTERESTED = /\b(not interested|no thank ?s?|not for us|not at (this|the) (time|moment)|we'?re (all set|fine)|don'?t need|do not need|no need)\b/i;
const CALL = /\b(call me|give me a call|phone me|ring me|call (me )?back|callback|speak (to|with) you|arrange a call)\b/i;
const PRICE = /(\bhow much\b|\bprice\b|\bpricing\b|\bcost\b|\bfees?\b|£\s?\d|\bquote\b)/i;
const AUDIT = /\b(audit|a report on|review of (our|my) (site|website))\b/i;
const WEBSITE = /\b(website|web ?site|web design|new site|redesign|our site)\b/i;
const INTEREST = /\b(interested|tell me more|sounds good|sounds great|please send|would like|happy to|go ahead|yes please|keen)\b/i;

/** Pierwsze dopasowanie wygrywa; kolejność chroni przed fałszywą zgodą (np. „not interested” zawiera „interested”). */
export function classifyIntent(input: IntentInput): Intent {
  if (input.kind === 'bounce') return 'BOUNCE';
  if (input.kind === 'unsubscribe') return 'DO_NOT_CONTACT';
  if (input.kind === 'auto_reply') return 'OUT_OF_OFFICE';

  const text = input.ownText;
  if (WRONG_RECIPIENT.test(text)) return 'WRONG_RECIPIENT';
  if (HAS_WEBSITE.test(text)) return 'HAS_WEBSITE_ALREADY';
  if (NOT_INTERESTED.test(text)) return 'NOT_INTERESTED';
  if (CALL.test(text)) return 'CALL_REQUEST';
  if (PRICE.test(text)) return 'PRICE_QUESTION';
  if (AUDIT.test(text)) return 'AUDIT_INTERESTED';
  if (WEBSITE.test(text) && INTEREST.test(text)) return 'WEBSITE_INTERESTED';
  if (INTEREST.test(text)) return 'INTERESTED';
  if (input.ownText.includes('?')) return 'QUESTION';
  return 'UNCERTAIN';
}

/** Intencje wymagające decyzji właściciela (NEEDS DAMIAN). */
export const needsOwner = (intent: Intent): boolean => intent === 'UNCERTAIN';
