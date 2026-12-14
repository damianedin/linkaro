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

export function ownText(text: string): string {
  const lines: string[] = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (QUOTE_START.test(line)) break;
    lines.push(line);
  }
  return lines.join('\n').trim().slice(0, 2000);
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
  const own = ownText(mail.text);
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
