/**
 * Silnik przygotowania odpowiedzi (en-GB) i Communication Review. Czysty: bez bazy i bez wysyłki.
 * Odpowiedź tylko nawiązuje do tego, co napisała firma; nie podaje cen, terminów ani faktów spoza wiadomości.
 */
import type { Intent } from './inbox-intent.js';
import type { WebsiteOpportunity } from './inbox-website.js';

export const DRAFT_INTENTS = [
  'INTERESTED',
  'WEBSITE_INTERESTED',
  'AUDIT_INTERESTED',
  'PRICE_QUESTION',
  'QUESTION',
  'CALL_REQUEST',
  'HAS_WEBSITE_ALREADY',
] as const;

export type DraftIntent = (typeof DRAFT_INTENTS)[number];

export const isDraftIntent = (intent: Intent): intent is DraftIntent => (DRAFT_INTENTS as readonly string[]).includes(intent);

export interface ResponseDraft {
  intent: DraftIntent;
  subject: string;
  body: string;
  /** Uwagi dla właściciela, które muszą być przeczytane przed zatwierdzeniem. */
  notes: string[];
}

export type ReviewStatus = 'READY_FOR_DAMIAN' | 'BLOCKED';

export interface ReviewResult {
  status: ReviewStatus;
  issues: string[];
}

const SIGN_OFF = 'Kind regards,\nOskar\nLINKARO';
const GREETING = 'Hello,';

/** Temat odpowiedzi: „Re:” raz, bez zdublowanego prefiksu z poprzedniej wiadomości. */
export function replySubject(subject: string): string {
  const clean = subject.replace(/^\s*((re|aw|sv)\s*:\s*)+/i, '').trim();
  return `Re: ${clean || 'your reply'}`;
}

const pack = (lines: string[]): string => lines.join('\n\n');

function interestedBody(lead: string, ask: string): string {
  return pack([GREETING, lead, ask, SIGN_OFF]);
}

/** Odpowiedź na intencję. Zwraca null, gdy intencja nie ma odpowiedzi sprzedażowej (np. NOT_INTERESTED, DNC, UNCERTAIN). */
export function prepareResponse(input: { intent: Intent; subject: string; opportunity?: WebsiteOpportunity | null }): ResponseDraft | null {
  const subject = replySubject(input.subject);
  switch (input.intent) {
    case 'INTERESTED':
      return {
        intent: 'INTERESTED',
        subject,
        body: interestedBody(
          'Thank you for your reply, it is good to hear from you.',
          'I would be happy to take the next step. Would a short call suit you, or would you prefer a brief outline by email first?',
        ),
        notes: [],
      };
    case 'WEBSITE_INTERESTED':
      return {
        intent: 'WEBSITE_INTERESTED',
        subject,
        body: interestedBody(
          'Thank you for your reply about a new website.',
          'I can walk you through what we would look at first. Would a short call suit you, or would you prefer a brief outline by email?',
        ),
        notes: [],
      };
    case 'AUDIT_INTERESTED':
      return {
        intent: 'AUDIT_INTERESTED',
        subject,
        body: interestedBody(
          'Thank you for your reply and for your interest in a review of your online presence.',
          'I can send a short outline of what the review would cover. Shall I do that?',
        ),
        notes: [],
      };
    case 'PRICE_QUESTION':
      return {
        intent: 'PRICE_QUESTION',
        subject,
        body: interestedBody(
          'Thank you for asking about pricing.',
          'The cost depends on what you need, so I would like to understand your requirements first. Could you tell me a little about what you have in mind? I will then come back to you with a clear figure.',
        ),
        notes: ['Cena nie jest podawana w odpowiedzi: właściciel ustala ją po poznaniu wymagań.'],
      };
    case 'QUESTION':
      return {
        intent: 'QUESTION',
        subject,
        body: interestedBody(
          'Thank you for your question.',
          'I will come back to you on it properly. In the meantime, is there anything else you would like to know?',
        ),
        notes: ['Pytanie klienta wymaga odpowiedzi właściciela: sprawdź treść przed zatwierdzeniem.'],
      };
    case 'CALL_REQUEST':
      return {
        intent: 'CALL_REQUEST',
        subject,
        body: interestedBody(
          'Thank you, I would be glad to speak with you.',
          'Could you suggest two or three times that suit you? Once you reply with a preferred time, I will confirm the call.',
        ),
        notes: [],
      };
    case 'HAS_WEBSITE_ALREADY': {
      // Bez zweryfikowanej okazji nie ma odpowiedzi: nie wysyłamy ogólnej oferty nowej strony.
      if (!input.opportunity) return null;
      const points = input.opportunity.issues.map((issue) => `- ${issue}`).join('\n');
      return {
        intent: 'HAS_WEBSITE_ALREADY',
        subject,
        body: pack([
          GREETING,
          `Thank you for telling us about your website. We had a quick look at ${input.opportunity.url} and noticed a few points that may be worth improving:\n${points}`,
          'Would it help if I sent you a short note with the details?',
          SIGN_OFF,
        ]),
        notes: ['Okazja oparta na automatycznej weryfikacji strony klienta.'],
      };
    }
    default:
      return null;
  }
}

const US_SPELLING = /\b(color|organize|favorite|apologize|program|center)\b/i;
const OVERCLAIM = /\b(guarantee[ds]?|best|cheapest|free|number one|#1)\b|100%/i;
const PLACEHOLDER = /[[\]{}]|\bTODO\b/;
const MONEY_OR_PERCENT = /[£$€]\s?\d|\d\s?%|\d+\s?(pounds|GBP)\b/i;

/** Communication Review: reguły stylu i bezpieczeństwa. Każde naruszenie blokuje gotowość do zatwierdzenia. */
export function reviewDraft(draft: ResponseDraft, allowedUrls: string[] = []): ReviewResult {
  const issues: string[] = [];
  const words = draft.body.split(/\s+/).filter(Boolean).length;
  if (words < 25 || words > 130) issues.push(`Długość ${words} słów (oczekiwane 25–130).`);
  if (draft.body.includes('!')) issues.push('Wykrzyknik: odpowiedź ma być spokojna.');
  if (US_SPELLING.test(draft.body)) issues.push('Pisownia amerykańska: wymagany en-GB.');
  if (OVERCLAIM.test(draft.body)) issues.push('Zbyt mocne obietnice (guarantee, best, free itd.).');
  if (PLACEHOLDER.test(draft.body)) issues.push('Pozostały znaki zastępcze.');
  if (MONEY_OR_PERCENT.test(draft.body)) issues.push('Kwota lub procent bez źródła w wiadomości klienta.');
  if (!/^Hello,/.test(draft.body)) issues.push('Brak powitania en-GB.');
  if (!draft.body.includes('Kind regards')) issues.push('Brak formuły zakończenia.');
  for (const url of draft.body.match(/https?:\/\/[^\s)]+/g) ?? []) {
    if (!allowedUrls.includes(url)) issues.push(`Adres spoza wiadomości klienta: ${url}`);
  }
  return { status: issues.length === 0 ? 'READY_FOR_DAMIAN' : 'BLOCKED', issues };
}
