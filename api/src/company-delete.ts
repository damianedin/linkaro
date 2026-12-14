import type pg from 'pg';

/**
 * Tabele, których istnienie blokuje trwałe usunięcie firmy (wysyłki, historia, blokady).
 * `outreach_messages` (migracja 006) jest wstrzymana i nie istnieje w bazie, więc nie jest tu liczona;
 * dodać ją dopiero razem z zastosowaniem migracji.
 */
export const DELETION_BLOCKERS = {
  outreach_sends: 'wysyłki e-mail',
  outreach_followups: 'wysyłki follow-up',
  inbox_messages: 'wiadomości przychodzące',
  contact_suppressions: 'blokady kontaktu',
  company_contact_history: 'historia zmian kontaktu',
  company_registrations: 'rejestracja automatu',
  duplicate_candidates: 'kandydaci na duplikat',
} as const;

export type DeletionBlockerKey = keyof typeof DELETION_BLOCKERS;

export interface DeletionBlocker {
  key: DeletionBlockerKey;
  label: string;
  count: number;
}

const BLOCKER_COUNTS_SQL = `
SELECT
  (SELECT count(*)::int FROM outreach_sends WHERE company_id = $1) AS outreach_sends,
  (SELECT count(*)::int FROM outreach_followups WHERE company_id = $1) AS outreach_followups,
  (SELECT count(*)::int FROM inbox_messages WHERE company_id = $1) AS inbox_messages,
  (SELECT count(*)::int FROM contact_suppressions WHERE company_id = $1) AS contact_suppressions,
  (SELECT count(*)::int FROM company_contact_history WHERE company_id = $1) AS company_contact_history,
  (SELECT count(*)::int FROM company_registrations WHERE company_id = $1) AS company_registrations,
  (SELECT count(*)::int FROM duplicate_candidates WHERE company_low = $1 OR company_high = $1) AS duplicate_candidates
`;

/** Nazwa wpisana przez administratora musi być dokładnie nazwą firmy (bez skrajnych spacji). */
export function isDeleteConfirmed(typedName: string, companyName: string): boolean {
  const expected = companyName.trim();
  return expected.length > 0 && typedName.trim() === expected;
}

/** Zamienia liczniki z bazy na listę blokad (tylko niezerowe), w stałej kolejności. */
export function blockersFrom(counts: Record<DeletionBlockerKey, number>): DeletionBlocker[] {
  return (Object.keys(DELETION_BLOCKERS) as DeletionBlockerKey[])
    .filter((key) => counts[key] > 0)
    .map((key) => ({ key, label: DELETION_BLOCKERS[key], count: counts[key] }));
}

export function describeBlockers(blockers: readonly DeletionBlocker[]): string {
  return blockers.map((blocker) => `${blocker.label} (${blocker.count})`).join(', ');
}

export async function findDeletionBlockers(client: pg.PoolClient, companyId: string): Promise<DeletionBlocker[]> {
  const result = await client.query<Record<DeletionBlockerKey, number>>(BLOCKER_COUNTS_SQL, [companyId]);
  const counts = result.rows[0];
  if (!counts) throw new Error('Brak wyniku sprawdzenia blokad usunięcia');
  return blockersFrom(counts);
}
