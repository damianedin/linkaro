import type pg from 'pg';
import { cleanLine } from './daily-report.js';

export interface ReplyNotice {
  company: string;
  from: string;
  subject: string;
  snippet: string | null;
}

/** Zachowuje akapity, usuwa pozostałe znaki sterujące z obcej treści. */
const cleanBlock = (value: string): string =>
  value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 600);

/** Odpowiedź wraz z flagą firmy testowej (internal_test); ta flaga decyduje, czy powiadomić właściciela. */
export interface ReplyCandidate extends ReplyNotice {
  is_test: boolean;
}

export async function findReply(pool: pg.Pool, messageId: string): Promise<ReplyCandidate | null> {
  const result = await pool.query<ReplyCandidate>(
    `SELECT c.name AS company, m.from_email AS "from", m.subject, m.snippet,
            EXISTS (SELECT 1 FROM contact_suppressions s
                     WHERE s.company_id = c.id AND s.reason = 'internal_test') AS is_test
       FROM inbox_messages m JOIN companies c ON c.id = m.company_id
      WHERE m.message_id = $1 AND m.kind = 'reply'`,
    [messageId],
  );
  return result.rows[0] ?? null;
}

/**
 * Powiadomienie właściciela o odpowiedzi firmy. Firmy testowe (internal_test) zostają
 * w Skrzynce jako TEST i nie generują wiadomości e-mail.
 */
export function ownerAlertNotice(reply: ReplyCandidate): { subject: string; text: string } | null {
  if (reply.is_test) return null;
  return renderReplyNotice(reply);
}

/** Natychmiastowe powiadomienie dla właściciela: zwykły tekst, bez HTML od obcego nadawcy. */
export function renderReplyNotice(reply: ReplyNotice): { subject: string; text: string } {
  const company = cleanLine(reply.company);
  const text = [
    'Firma odpowiedziała na wiadomość LINKARO.',
    '',
    `Firma: ${company}`,
    `Od: ${cleanLine(reply.from)}`,
    `Temat: ${cleanLine(reply.subject) || '(bez tematu)'}`,
    '',
    'Początek wiadomości:',
    cleanBlock(reply.snippet ?? '') || '(brak treści)',
    '',
    'Odpisz ze skrzynki info@linkaro.co.uk (nie odpowiadaj na to powiadomienie).',
    'Całą wiadomość znajdziesz w tej skrzynce, a firmę w panelu LINKARO.',
  ].join('\n');
  return { subject: `LINKARO: odpowiedź od ${company}`, text: `${text}\n` };
}
