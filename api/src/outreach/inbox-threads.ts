/** Czysta logika Skrzynki: grupowanie po firmie i filtry. Bez bazy, testowalna w izolacji. */

export type InboxFilter = 'all' | 'unread' | 'unmatched' | 'test' | 'system';
export const INBOX_FILTERS: readonly InboxFilter[] = ['all', 'unread', 'unmatched', 'test', 'system'];

/** Rodzaje, które wpadają do Skrzynki. `unmatched_unsubscribe` to wypis z nieznanego adresu (NIEPRZYPISANE). */
export const LISTED_KINDS = ['reply', 'unsubscribe', 'bounce', 'unmatched_unsubscribe'] as const;
/** Rodzaje systemowe (zwrot, wypis) dla filtra BOUNCE / SYSTEM. */
const SYSTEM_KINDS = new Set(['bounce', 'unsubscribe', 'unmatched_unsubscribe']);

export interface InboxRow {
  id: string;
  kind: string;
  company_id: string | null;
  company_name: string | null;
  from_email: string;
  subject: string;
  snippet: string | null;
  received_at: Date;
  read_at: Date | null;
  is_test: boolean;
}

export interface InboxThread {
  /** `company:<id>` dla firmy, `unmatched:<adres>` dla nieprzypisanej korespondencji z jednego adresu. */
  key: string;
  company_id: string | null;
  company_name: string | null;
  from_email: string;
  is_test: boolean;
  unmatched: boolean;
  unread: number;
  message_count: number;
  last_kind: string;
  last_subject: string;
  last_snippet: string | null;
  last_at: Date;
  has_system: boolean;
}

export function threadKey(row: Pick<InboxRow, 'company_id' | 'from_email'>): string {
  return row.company_id ? `company:${row.company_id}` : `unmatched:${row.from_email}`;
}

/** Grupuje wiersze w wątki i sortuje: najnowsza aktywność na górze. */
export function groupThreads(rows: InboxRow[]): InboxThread[] {
  const byKey = new Map<string, InboxThread>();
  for (const row of rows) {
    const key = threadKey(row);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        company_id: row.company_id,
        company_name: row.company_name,
        from_email: row.from_email,
        is_test: row.is_test,
        unmatched: row.company_id === null,
        unread: row.read_at ? 0 : 1,
        message_count: 1,
        last_kind: row.kind,
        last_subject: row.subject,
        last_snippet: row.snippet,
        last_at: row.received_at,
        has_system: SYSTEM_KINDS.has(row.kind),
      });
      continue;
    }
    existing.message_count += 1;
    existing.unread += row.read_at ? 0 : 1;
    existing.is_test = existing.is_test || row.is_test;
    existing.has_system = existing.has_system || SYSTEM_KINDS.has(row.kind);
    if (row.received_at > existing.last_at) {
      existing.last_at = row.received_at;
      existing.last_kind = row.kind;
      existing.last_subject = row.subject;
      existing.last_snippet = row.snippet;
    }
  }
  return [...byKey.values()].sort((a, b) => b.last_at.getTime() - a.last_at.getTime());
}

export function filterThreads(threads: InboxThread[], filter: InboxFilter): InboxThread[] {
  switch (filter) {
    case 'unread':
      return threads.filter((thread) => thread.unread > 0);
    case 'unmatched':
      return threads.filter((thread) => thread.unmatched);
    case 'test':
      return threads.filter((thread) => thread.is_test);
    case 'system':
      return threads.filter((thread) => thread.has_system);
    case 'all':
      return threads;
  }
}

export function filterCounts(threads: InboxThread[]): Record<InboxFilter, number> {
  return Object.fromEntries(INBOX_FILTERS.map((filter) => [filter, filterThreads(threads, filter).length])) as Record<InboxFilter, number>;
}
