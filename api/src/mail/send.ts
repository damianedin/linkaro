import type { Transporter } from 'nodemailer';
import { assertSendingAllowed, type MailConfig } from './config.js';

export class SendBlockedError extends Error {}

/** Stan rekordu firmy i wiadomości sprawdzany tuż przed wysyłką. Każde naruszenie blokuje wysyłkę. */
export interface SendEligibility {
  /** Adres jest na liście wykluczeń (contact_suppressions). */
  suppressed: boolean;
  /** Firma ma blokadę kontaktu (contact_hold). */
  contactHold: boolean;
  /** Adres e-mail firmy przeszedł weryfikację składni, domeny i źródła. */
  emailVerified: boolean;
}

export interface ApprovedMessage {
  /** Message-ID wiadomości, której to jest przypomnienie (ten sam wątek). */
  inReplyTo?: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Imię/identyfikator osoby, która ręcznie zatwierdziła tę konkretną wiadomość. */
  approvedBy: string;
  eligibility: SendEligibility;
  /** Obrazy osadzone w treści (np. logo jako cid:). */
  inlineImages?: { cid: string; filename: string; content: Buffer; contentType: 'image/png' | 'image/jpeg' }[];
  /** Adres wypisu do nagłówka List-Unsubscribe (https: lub mailto:). */
  listUnsubscribe?: string;
}

export interface SendResult {
  messageId: string;
}

const EMAIL_PATTERN = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

/**
 * Jedyna droga wysyłki. Wysyła tylko wiadomość zatwierdzoną ręcznie, dla adresata kwalifikującego się
 * do kontaktu, przy odblokowanej bramce prawnej. Nadawca i Reply-To pochodzą wyłącznie z konfiguracji.
 */
export async function sendApprovedEmail(
  config: MailConfig,
  transport: Pick<Transporter, 'sendMail'>,
  message: ApprovedMessage,
): Promise<SendResult> {
  assertSendingAllowed(config);
  if (message.approvedBy.trim() === '') throw new SendBlockedError('Brak ręcznego zatwierdzenia wiadomości');
  if (message.eligibility.suppressed) throw new SendBlockedError('Adres na liście wykluczeń');
  if (message.eligibility.contactHold) throw new SendBlockedError('Firma ma blokadę kontaktu');
  if (!message.eligibility.emailVerified) throw new SendBlockedError('E-mail firmy nie jest zweryfikowany');
  if (!EMAIL_PATTERN.test(message.to) || /[\r\n]/.test(message.to)) {
    throw new SendBlockedError('Nieprawidłowy adres odbiorcy');
  }

  const info = await transport.sendMail({
    from: { name: config.fromName, address: config.fromAddress },
    replyTo: config.replyTo,
    ...(message.inReplyTo ? { inReplyTo: message.inReplyTo, references: message.inReplyTo } : {}),
    to: message.to,
    subject: message.subject,
    html: message.html,
    text: message.text,
    ...(message.inlineImages?.length
      ? {
          attachments: message.inlineImages.map((image) => ({
            filename: image.filename,
            content: image.content,
            contentType: image.contentType,
            cid: image.cid,
            contentDisposition: 'inline' as const,
          })),
        }
      : {}),
    ...(message.listUnsubscribe && !/[\r\n<>]/.test(message.listUnsubscribe)
      ? { list: { unsubscribe: message.listUnsubscribe } }
      : {}),
  });
  return { messageId: String(info.messageId) };
}
