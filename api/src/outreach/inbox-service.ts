import type pg from 'pg';
import { z } from 'zod';
import { CUSTOMER_CONTENT_LIMIT, SNIPPET_LIMIT, classifyMail, htmlToText, type Classification, type InboundMail } from './inbox-classify.js';
import { classifyIntent, type Intent } from './inbox-intent.js';
import { isDraftIntent } from './inbox-response.js';
import { PoliteFetcher, type PageFetcher } from '../enrichment/fetcher.js';
import { storeDraft } from './inbox-drafts.js';
import { suppressContact } from './suppression.js';

const header = z.string().max(5000).nullish();
const ABOUT_US = /(^\s*unsubscribe\b|linkaro|get found by local customers)/i;
/** Nieprzypisane odpowiedzi to tylko wiadomości będące odpowiedzią (Re/AW/SV); reszta poczty nie jest zapisywana. */
const REPLY_SUBJECT = /^\s*(re|aw|sv)\s*:/i;
/** Rodzaje, dla których zapisujemy czystą treść klienta. Odbicia i autoodpowiedzi nie są jego słowami. */
const CONTENT_KINDS: ReadonlySet<Classification['kind']> = new Set(['reply', 'unsubscribe']);

/** Mail z n8n: `text` to zwykły tekst; gdy go brakuje, treść wyciągamy z `html` (bez skryptów i cytatów). */
export const inboundMailSchema = z
  .object({
    messageId: z.string().trim().min(1).max(300),
    from: z.string().trim().toLowerCase().min(3).max(320),
    subject: z.string().max(2000).default(''),
    text: z.string().max(200_000).default(''),
    html: z.string().max(400_000).nullish(),
    inReplyTo: header,
    references: header,
    autoSubmitted: header,
  })
  .transform(({ html, text, ...rest }) => ({ ...rest, text: text.trim() ? text : htmlToText(html ?? '') }));

/** Intencje, po których firma wypada z sekwencji (follow-up), bez ruszania suppression. */
const CLOSING_REASON: Partial<Record<Intent, 'not_interested' | 'has_website' | 'do_not_contact'>> = {
  NOT_INTERESTED: 'not_interested',
  HAS_WEBSITE_ALREADY: 'has_website',
  DO_NOT_CONTACT: 'do_not_contact',
};

export type InboxResult = 'reply' | 'unsubscribe' | 'bounce' | 'auto_reply' | 'unmatched_unsubscribe' | 'duplicate' | 'ignored';

interface Match {
  id: string;
  email: string | null;
}

/** Firma, której dotyczy wiadomość: token wypisu, odpowiedź na nasze Message-ID albo adres, na który pisaliśmy. */
async function matchCompany(db: pg.PoolClient, mail: InboundMail, found: Classification): Promise<Match | null> {
  if (found.token) {
    const byToken = await db.query<Match>('SELECT id, email FROM companies WHERE unsubscribe_token = $1', [found.token]);
    if (byToken.rows[0]) return byToken.rows[0];
  }
  if (found.referencedIds.length > 0) {
    const byThread = await db.query<Match>(
      `SELECT c.id, c.email FROM companies c
        WHERE c.id IN (SELECT company_id FROM outreach_sends WHERE message_id = ANY($1)
                        UNION SELECT company_id FROM outreach_followups WHERE message_id = ANY($1))
        LIMIT 1`,
      [found.referencedIds],
    );
    if (byThread.rows[0]) return byThread.rows[0];
  }
  const byAddress = await db.query<Match>(
    `SELECT c.id, c.email FROM companies c
       JOIN outreach_sends o ON o.company_id = c.id AND o.status = 'sent'
      WHERE lower(c.email) = $1 OR lower(o.recipient_email) = $1
      LIMIT 1`,
    [mail.from],
  );
  return byAddress.rows[0] ?? null;
}

/** Zwrot dotyczy tylko adresu, na który faktycznie wysłaliśmy wiadomość. */
async function matchBounce(db: pg.PoolClient, recipients: string[]): Promise<Match | null> {
  if (recipients.length === 0) return null;
  const result = await db.query<Match>(
    `SELECT company_id AS id, recipient_email AS email FROM outreach_sends
      WHERE status = 'sent' AND lower(recipient_email) = ANY($1)
      ORDER BY sent_at DESC LIMIT 1`,
    [recipients],
  );
  return result.rows[0] ?? null;
}

/**
 * Zapisuje skutek jednej wiadomości. Idempotentne po Message-ID. Poczta niezwiązana z wysyłką nie jest
 * zapisywana (poza prośbą o wypis z nieznanego adresu: ten adres też trafia na listę „nie wysyłać”).
 */
export async function processInboundMail(
  pool: pg.Pool,
  mail: InboundMail,
  fetcher: PageFetcher = new PoliteFetcher(),
): Promise<{ result: InboxResult; companyId: string | null }> {
  // Znak życia skrzynki: bez niego przypomnienia nie wychodzą.
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('inbox_heartbeat', '{}', now())
     ON CONFLICT (key) DO UPDATE SET updated_at = now()`,
  );
  const found = classifyMail(mail);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const company = found.kind === 'bounce' ? await matchBounce(client, found.failedRecipients) : await matchCompany(client, mail, found);
    let kind: InboxResult = found.kind;
    if (!company) {
      // Newslettery też mają słowo „unsubscribe”: z nieznanego adresu liczy się tylko prośba dotycząca LINKARO.
      if (found.kind === 'unsubscribe' && ABOUT_US.test(mail.subject)) {
        kind = 'unmatched_unsubscribe';
      } else if (found.kind === 'reply' && REPLY_SUBJECT.test(mail.subject)) {
        // Odpowiedź bez wiarygodnego dopasowania trafia do NIEPRZYPISANE. Firmy nie zgadujemy po nazwie ani podobieństwie.
        kind = 'reply';
      } else {
        await client.query('COMMIT');
        return { result: 'ignored', companyId: null };
      }
    }
    // Intencja liczy się z pełnej treści odpowiedzi; sama nie zmienia blokad (DO_NOT_CONTACT wynika z wypisu).
    const intent: Intent = classifyIntent({ kind: found.kind, ownText: found.ownText });
    const inserted = await client.query(
      `INSERT INTO inbox_messages (message_id, company_id, kind, from_email, subject, snippet, body_clean, intent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (message_id) DO NOTHING RETURNING id`,
      [
        mail.messageId,
        company?.id ?? null,
        kind,
        mail.from,
        mail.subject.slice(0, 300),
        found.ownText.slice(0, SNIPPET_LIMIT),
        CONTENT_KINDS.has(found.kind) ? found.ownText.slice(0, CUSTOMER_CONTENT_LIMIT) : null,
        intent,
      ],
    );
    if ((inserted.rowCount ?? 0) === 0) {
      await client.query('COMMIT');
      return { result: 'duplicate', companyId: company?.id ?? null };
    }
    const insertedId = inserted.rows[0]?.id as string;
    const closing = CLOSING_REASON[intent];
    if (closing && company) {
      // Zamknięcie okazji: tylko wpis w outreach_opportunity_closures; suppression i contact_hold zostają jak były.
      await client.query(
        'INSERT INTO outreach_opportunity_closures (company_id, reason, source_message_id) VALUES ($1, $2, $3) ON CONFLICT (company_id) DO NOTHING',
        [company.id, closing, insertedId],
      );
    }
    if (found.kind === 'unsubscribe') {
      await suppressContact(client, { email: company?.email ?? mail.from, companyId: company?.id ?? null, reason: 'unsubscribed' });
      // Wypis z innego adresu niż firmowy blokuje oba.
      if (company?.email && company.email.toLowerCase() !== mail.from) {
        await suppressContact(client, { email: mail.from, companyId: company.id, reason: 'unsubscribed' });
      }
    }
    if (found.kind === 'bounce' && company) {
      // Zwrot blokuje tylko adres, który odbił wiadomość; firma i jej historia zostają (bez companyId).
      await suppressContact(client, { email: company.email, companyId: null, reason: 'bounce' });
    }
    await client.query(`INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('system', $1, $2, '{}')`, [
      `inbox_${kind}`,
      company?.id ?? null,
    ]);
    await client.query('COMMIT');
    if (company && kind === 'reply' && (isDraftIntent(intent) || intent === 'UNCERTAIN')) {
      await storeDraft(pool, { messageId: insertedId, intent, subject: mail.subject, ownText: found.ownText }, fetcher);
    }
    return { result: kind, companyId: company?.id ?? null };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
