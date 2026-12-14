/**
 * Czysta klasyfikacja poczty przychodzącej na info@linkaro.co.uk. Bez bazy i bez sieci.
 * Treść pochodzi od obcych osób: jest tylko danymi, nigdy poleceniem.
 */

export interface InboundMail {
  messageId: string;
  from: string;
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  autoSubmitted?: string | null;
}

export type MailKind = 'bounce' | 'unsubscribe' | 'auto_reply' | 'reply';

export interface Classification {
  kind: MailKind;
  /** Token z tematu „Unsubscribe <token>” (nagłówek List-Unsubscribe): wiarygodny niezależnie od nadawcy. */
  token: string | null;
  /** Adresy, do których nie udało się trwale dostarczyć wiadomości. */
  failedRecipients: string[];
  /** Message-ID wiadomości, na które to jest odpowiedź. */
  referencedIds: string[];
  /** Tekst napisany przez nadawcę (bez cytatu naszej wiadomości). */
  ownText: string;
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ADDRESS = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i;
const DAEMON = /^(mailer-daemon|postmaster|mail-daemon|maildelivery)@/i;
const DELAY_ONLY = /(delayed|delay notification|will (re)?try|still trying|warning: could not send)/i;
const HARD_FAILURE = /(\b5\.\d{1,3}\.\d{1,3}\b|\b55[0-4]\b|permanent (error|failure)|user unknown|does not exist|no such user)/i;
const AUTO_SUBJECT = /^\s*(automatic reply|auto(matic)?[- ]?(reply|response)|out of (the )?office|autoreply|thank you for (your )?(email|message|contacting|getting in touch))/i;
const OPT_OUT = /(\bunsubscribe\b|\bremove (me|us|my|our)\b|\bstop (emailing|contacting|sending)\b|\bdo ?n[o']t (email|contact) (me|us)\b|^\s*stop\s*[.!]?\s*$)/im;
/** Początek cytatu: od tego miejsca tekst nie jest już słowami nadawcy. */
const QUOTE_START = /^(\s*>|On .{0,200}wrote:|-{2,}\s*Original Message|_{8,}|From: |Sent from my |LINKARO is a UK business directory|Your business details come from|Unsubscribe from future invitations)/i;

/** Górny limit czystej treści klienta (znaki). Zgodny z ograniczeniem kolumny body_clean. */
export const CUSTOMER_CONTENT_LIMIT = 20_000;
/** Długość podglądu (snippet) pokazywanego na liście; pełna treść jest w body_clean. */
export const SNIPPET_LIMIT = 600;

const POLISH_QUOTE_LINE = /^W dniu .{0,200}napisa[łl]/i;
const SIGNATURE_DELIMITER = /^--\s*$/;
const SUBJECT_ECHO_LINE = /^\s*(subject|temat)\s*:/i;
const OPENING_ON_LINE = /^On .{0,200}$/i;
const WROTE_LINE = /wrote:\s*$/i;

const normalizeSubject = (subject: string): string => subject.replace(/^\s*((re|aw|sv|fw|fwd)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Czy linia zaczyna cytat. „On …” bywa złamane na dwie linie: wtedy kluczem jest „wrote:” w następnej. */
function startsQuote(line: string, next: string | undefined): boolean {
  if (QUOTE_START.test(line) || POLISH_QUOTE_LINE.test(line.trim())) return true;
  return OPENING_ON_LINE.test(line.trim()) && WROTE_LINE.test(next ?? '');
}

/**
 * Czysta treść nadawcy: tekst przed cytatem naszej wiadomości, stopką i separatorem podpisu,
 * bez linii z echem tematu. Zwraca to, co klient napisał, do limitu CUSTOMER_CONTENT_LIMIT.
 */
export function ownText(text: string, subject = ''): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const topic = normalizeSubject(subject);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (startsQuote(line, lines[i + 1])) break;
    if (SIGNATURE_DELIMITER.test(line)) break;
    if (SUBJECT_ECHO_LINE.test(line)) continue;
    if (topic.length > 3 && normalizeSubject(line) === topic) continue;
    kept.push(line);
  }
  return kept.join('\n').trim().slice(0, CUSTOMER_CONTENT_LIMIT);
}

const NAMED_ENTITIES: Record<string, string> = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
      if (body[0] === '#') {
        const code = body[1]?.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
    })
    .replace(/&amp;/gi, '&');
}

const MAX_HTML_INPUT = 200_000;
const DROPPED_BLOCK_OPEN = /<(script|style|head|blockquote)\b[^<>]*>/gi;
const DROPPED_BLOCK_CLOSE = /<\/(script|style|head|blockquote)\s*>/gi;

/**
 * Usuwa bloki script/style/head/blockquote jednym przejściem po wejściu (czas liniowy).
 * Niedomknięty blok usuwa tylko swój znacznik otwierający, a treść zostaje.
 */
function stripDroppedBlocks(html: string): string {
  const closes = [...html.matchAll(DROPPED_BLOCK_CLOSE)].map((m) => ({
    name: (m[1] ?? '').toLowerCase(),
    start: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
  }));
  const cursors = new Map<string, number>();
  const parts: string[] = [];
  let pos = 0;
  for (const open of html.matchAll(DROPPED_BLOCK_OPEN)) {
    const start = open.index ?? 0;
    if (start < pos) continue;
    const openEnd = start + open[0].length;
    const name = (open[1] ?? '').toLowerCase();
    let i = cursors.get(name) ?? 0;
    let close = closes[i];
    while (close && (close.name !== name || close.start < openEnd)) {
      i++;
      close = closes[i];
    }
    cursors.set(name, i);
    parts.push(html.slice(pos, start));
    pos = close ? close.end : openEnd;
  }
  parts.push(html.slice(pos));
  return parts.join('');
}

/** Zamienia HTML na zwykły tekst: bez skryptów, stylów i cytatów (blockquote), z podziałem na linie. */
export function htmlToText(html: string): string {
  const withoutBlocks = stripDroppedBlocks(html.slice(0, MAX_HTML_INPUT))
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6])\s*>/gi, '\n\n')
    .replace(/<\/(div|li|tr)\s*>/gi, '\n');
  return decodeEntities(withoutBlocks.replace(/<[^<>]*>/g, ''));
}

function failedRecipientsOf(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/^(?:Final|Original)-Recipient:\s*rfc822;\s*<?([^\s<>;]+@[^\s<>;]+?)>?\s*$/gim)) {
    if (match[1]) found.add(match[1].toLowerCase());
  }
  if (found.size === 0) {
    // Format IONOS/Exim: nieudany adres stoi sam w wierszu.
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim().replace(/^<|>:?$|:$/g, '');
      const address = ADDRESS.exec(trimmed)?.[0];
      if (address && address === trimmed) found.add(address.toLowerCase());
    }
  }
  return [...found];
}

export function classifyMail(mail: InboundMail): Classification {
  const own = ownText(mail.text, mail.subject);
  const referencedIds = [...`${mail.inReplyTo ?? ''} ${mail.references ?? ''}`.matchAll(/<[^<>\s]+>/g)].map((m) => m[0]);
  const base = { token: null, failedRecipients: [] as string[], referencedIds, ownText: own };

  if (DAEMON.test(mail.from.trim())) {
    const report = `${mail.subject}\n${mail.text}`;
    const hard = HARD_FAILURE.test(report) && !DELAY_ONLY.test(mail.subject);
    // Raport o opóźnieniu to tylko informacja, nie powód do wykluczenia adresu.
    return hard ? { ...base, kind: 'bounce', failedRecipients: failedRecipientsOf(mail.text) } : { ...base, kind: 'auto_reply' };
  }

  const subjectToken = /\bunsubscribe\b/i.test(mail.subject) ? (UUID.exec(mail.subject)?.[0]?.toLowerCase() ?? null) : null;
  if (subjectToken) return { ...base, kind: 'unsubscribe', token: subjectToken };

  const automatic = (mail.autoSubmitted && mail.autoSubmitted.trim().toLowerCase() !== 'no') || AUTO_SUBJECT.test(mail.subject);
  if (automatic) return { ...base, kind: 'auto_reply' };

  // „Re: <nasz temat>” nie zawiera słowa unsubscribe, więc temat można sprawdzać razem z treścią.
  if (OPT_OUT.test(mail.subject) || OPT_OUT.test(own.slice(0, 500))) return { ...base, kind: 'unsubscribe' };
  return { ...base, kind: 'reply' };
}
