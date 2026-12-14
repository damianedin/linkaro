import type pg from 'pg';
import {
  filterCounts,
  filterThreads,
  groupThreads,
  LISTED_KINDS,
  type InboxFilter,
  type InboxRow,
  type InboxThread,
} from './inbox-threads.js';

/** Firma testowa właściciela (suppression `internal_test`): jej wiadomości pokazujemy jako TEST. */
const TEST_FLAG = `EXISTS (SELECT 1 FROM contact_suppressions s WHERE s.company_id = m.company_id AND s.reason = 'internal_test')`;
/** Miękko usunięte wiadomości znikają tylko z widoków Skrzynki; wysyłka i blokady czytają tabelę bez tego warunku. */
const VISIBLE = 'm.deleted_at IS NULL';

export interface InboxList {
  unread: number;
  threads: InboxThread[];
  counts: Record<string, number>;
}

export interface TimelineEntry {
  type: 'incoming' | 'sent';
  at: Date;
  id: string;
  kind: string;
  label: string;
  from_email: string | null;
  subject: string | null;
  snippet: string | null;
  read_at: Date | null;
  is_test: boolean;
  deletable: boolean;
  /** Pełna czysta treść klienta; null dla starych wiadomości (zapisanych tylko jako podgląd) i wpisów wysłanych. */
  body: string | null;
  /** Intencja odpowiedzi (tylko wiadomości przychodzące). */
  intent: string | null;
  /** Stan szkicu odpowiedzi, jeśli istnieje. */
  draft_status: string | null;
}

export interface CompanyTimeline {
  timeline: TimelineEntry[];
}

export async function loadInboxRows(pool: pg.Pool, limit = 1000): Promise<InboxRow[]> {
  const result = await pool.query<InboxRow>(
    `SELECT m.id, m.kind, m.company_id, c.name AS company_name, m.from_email, m.subject, m.snippet,
            m.received_at, m.read_at, ${TEST_FLAG} AS is_test
       FROM inbox_messages m
       LEFT JOIN companies c ON c.id = m.company_id
      WHERE ${VISIBLE} AND m.kind = ANY($1)
      ORDER BY m.received_at DESC
      LIMIT $2`,
    [LISTED_KINDS, limit],
  );
  return result.rows;
}

/** Wątki firm i nieprzypisanej korespondencji (wg filtra); liczniki liczone zawsze ze wszystkich wątków. */
export async function listInbox(pool: pg.Pool, filter: InboxFilter = 'all'): Promise<InboxList> {
  const all = groupThreads(await loadInboxRows(pool));
  return {
    unread: all.reduce((sum, thread) => sum + thread.unread, 0),
    threads: filterThreads(all, filter),
    counts: filterCounts(all),
  };
}

export async function companyTimeline(pool: pg.Pool, companyId: string): Promise<CompanyTimeline> {
  const [incoming, sends, followups] = await Promise.all([
    pool.query<{ id: string; kind: string; from_email: string; subject: string; snippet: string; body_clean: string | null; received_at: Date; read_at: Date | null; is_test: boolean; intent: string | null; draft_status: string | null }>(
      `SELECT m.id, m.kind, m.from_email, m.subject, m.snippet, m.body_clean, m.received_at, m.read_at, ${TEST_FLAG} AS is_test,
              m.intent, d.review_status AS draft_status
         FROM inbox_messages m
         LEFT JOIN inbox_drafts d ON d.inbox_message_id = m.id
        WHERE m.company_id = $1 AND ${VISIBLE}
        ORDER BY m.received_at ASC
        LIMIT 200`,
      [companyId],
    ),
    pool.query<{ id: string; recipient_email: string; sent_at: Date; mode: string }>(
      `SELECT id, recipient_email, sent_at, mode FROM outreach_sends
        WHERE company_id = $1 AND status = 'sent' AND sent_at IS NOT NULL
        ORDER BY sent_at ASC LIMIT 50`,
      [companyId],
    ),
    pool.query<{ id: string; recipient_email: string; sent_at: Date; mode: string }>(
      `SELECT id, recipient_email, sent_at, mode FROM outreach_followups
        WHERE company_id = $1 AND status = 'sent' AND sent_at IS NOT NULL
        ORDER BY sent_at ASC LIMIT 50`,
      [companyId],
    ),
  ]);
  const incomingEntries: TimelineEntry[] = incoming.rows.map((row) => ({
    type: 'incoming',
    at: row.received_at,
    id: row.id,
    kind: row.kind,
    label: row.kind,
    from_email: row.from_email,
    subject: row.subject,
    snippet: row.snippet,
    body: row.body_clean,
    read_at: row.read_at,
    is_test: row.is_test,
    deletable: true,
    intent: row.intent,
    draft_status: row.draft_status,
  }));
  const sentEntries = (rows: typeof sends.rows, label: string): TimelineEntry[] =>
    rows.map((row) => ({
      type: 'sent',
      at: row.sent_at,
      id: row.id,
      kind: label,
      label,
      from_email: row.recipient_email,
      subject: null,
      snippet: null,
      body: null,
      read_at: null,
      is_test: false,
      deletable: false,
      intent: null,
      draft_status: null,
    }));
  const timeline = [...incomingEntries, ...sentEntries(sends.rows, 'first_contact'), ...sentEntries(followups.rows, 'followup')].sort(
    (a, b) => a.at.getTime() - b.at.getTime(),
  );
  return { timeline };
}

export async function unmatchedMessages(pool: pg.Pool, fromEmail: string): Promise<InboxRow[]> {
  const result = await pool.query<InboxRow>(
    `SELECT m.id, m.kind, m.company_id, NULL::text AS company_name, m.from_email, m.subject, m.snippet,
            m.received_at, m.read_at, false AS is_test
       FROM inbox_messages m
      WHERE ${VISIBLE} AND m.company_id IS NULL AND m.kind = ANY($1) AND m.from_email = $2
      ORDER BY m.received_at ASC
      LIMIT 200`,
    [LISTED_KINDS, fromEmail],
  );
  return result.rows;
}

/** Zwraca false, gdy wiersza nie ma. Ponowne oznaczenie nie zmienia daty pierwszego przeczytania. */
export async function markInboxRead(pool: pg.Pool, id: string): Promise<boolean> {
  const result = await pool.query(`UPDATE inbox_messages SET read_at = COALESCE(read_at, now()) WHERE id = $1 RETURNING id`, [id]);
  return (result.rowCount ?? 0) > 0;
}

export async function markInboxUnread(pool: pg.Pool, id: string): Promise<boolean> {
  const result = await pool.query(`UPDATE inbox_messages SET read_at = NULL WHERE id = $1 RETURNING id`, [id]);
  return (result.rowCount ?? 0) > 0;
}

export async function markCompanyInboxRead(pool: pg.Pool, companyId: string): Promise<number> {
  const result = await pool.query(
    `UPDATE inbox_messages SET read_at = now() WHERE company_id = $1 AND read_at IS NULL AND deleted_at IS NULL AND kind = ANY($2)`,
    [companyId, LISTED_KINDS],
  );
  return result.rowCount ?? 0;
}

export async function markCompanyInboxUnread(pool: pg.Pool, companyId: string): Promise<number> {
  const result = await pool.query(
    `UPDATE inbox_messages SET read_at = NULL WHERE company_id = $1 AND read_at IS NOT NULL AND deleted_at IS NULL AND kind = ANY($2)`,
    [companyId, LISTED_KINDS],
  );
  return result.rowCount ?? 0;
}

/**
 * Miękkie usunięcie: tylko `deleted_at` w inbox_messages. Nie dotyka contact_suppressions, companies (DO_NOT_CONTACT),
 * outreach_* ani zdarzeń wysyłki, więc wypis i zwrot dalej blokują kontakt.
 */
export async function softDeleteMessage(pool: pg.Pool, id: string): Promise<boolean> {
  const result = await pool.query(`UPDATE inbox_messages SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [id]);
  return (result.rowCount ?? 0) > 0;
}

export async function restoreMessage(pool: pg.Pool, id: string): Promise<boolean> {
  const result = await pool.query(`UPDATE inbox_messages SET deleted_at = NULL WHERE id = $1 AND deleted_at IS NOT NULL RETURNING id`, [id]);
  return (result.rowCount ?? 0) > 0;
}

export async function softDeleteCompanyInbox(pool: pg.Pool, companyId: string): Promise<number> {
  const result = await pool.query(
    `UPDATE inbox_messages SET deleted_at = now() WHERE company_id = $1 AND deleted_at IS NULL AND kind = ANY($2)`,
    [companyId, LISTED_KINDS],
  );
  return result.rowCount ?? 0;
}

export async function restoreCompanyInbox(pool: pg.Pool, companyId: string): Promise<number> {
  const result = await pool.query(`UPDATE inbox_messages SET deleted_at = NULL WHERE company_id = $1 AND deleted_at IS NOT NULL`, [companyId]);
  return result.rowCount ?? 0;
}

export async function softDeleteUnmatched(pool: pg.Pool, fromEmail: string): Promise<number> {
  const result = await pool.query(
    `UPDATE inbox_messages SET deleted_at = now() WHERE company_id IS NULL AND from_email = $1 AND deleted_at IS NULL AND kind = ANY($2)`,
    [fromEmail, LISTED_KINDS],
  );
  return result.rowCount ?? 0;
}

export async function restoreUnmatched(pool: pg.Pool, fromEmail: string): Promise<number> {
  const result = await pool.query(
    `UPDATE inbox_messages SET deleted_at = NULL WHERE company_id IS NULL AND from_email = $1 AND deleted_at IS NOT NULL`,
    [fromEmail],
  );
  return result.rowCount ?? 0;
}

export interface ResponseDraftView {
  intent: string;
  subject: string | null;
  body: string | null;
  review_status: 'READY_FOR_DAMIAN' | 'BLOCKED' | 'NEEDS_DAMIAN';
  review_issues: string[];
  notes: string[];
  website: unknown;
  approved_at: Date | null;
  is_test: boolean;
}

/** Szkic odpowiedzi do podglądu właściciela. Nic nie wysyła. */
export async function loadDraft(pool: pg.Pool, messageId: string): Promise<ResponseDraftView | null> {
  const result = await pool.query<ResponseDraftView>(
    `SELECT d.intent, d.subject, d.body, d.review_status, d.review_issues, d.notes, d.website, d.approved_at,
            ${TEST_FLAG} AS is_test
       FROM inbox_drafts d JOIN inbox_messages m ON m.id = d.inbox_message_id
      WHERE d.inbox_message_id = $1`,
    [messageId],
  );
  return result.rows[0] ?? null;
}

/**
 * Zatwierdzenie przez właściciela: tylko znacznik approved_at. Brak ścieżki wysyłki: wysyłka odbywa się
 * osobno, po świeżym sprawdzeniu. Firmy testowe nie są zatwierdzane (SEND = NEVER).
 */
export async function approveDraft(pool: pg.Pool, messageId: string): Promise<'approved' | 'not_ready' | 'missing'> {
  const draft = await loadDraft(pool, messageId);
  if (!draft) return 'missing';
  if (draft.review_status !== 'READY_FOR_DAMIAN' || draft.is_test) return 'not_ready';
  await pool.query('UPDATE inbox_drafts SET approved_at = COALESCE(approved_at, now()) WHERE inbox_message_id = $1', [messageId]);
  return 'approved';
}
