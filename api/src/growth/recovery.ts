import type { ReevaluationRow } from './reevaluate.js';

/**
 * Growth v2 / P2: odzyskiwanie istniejących firm.
 *
 *   istniejący kandydaci → zapisane dowody → ponowna ocena → CONFIRMED / PROBABLE / REVIEW / REJECT → lista do odzyskania.
 *
 * Lista jest WYŁĄCZNIE propozycją: nic nie zmienia statusów ani nie tworzy firm. Następny krok każdej pozycji
 * wykonuje człowiek (albo – w przyszłości – osobny, zatwierdzony proces promocji).
 */

export type RecoveryAction =
  /** Strona potwierdzona twardym dowodem: sprawdzić e-mail z domeny i zatwierdzić promocję do LINKARO. */
  | 'approve_promotion'
  /** Strona prawdopodobna: człowiek potwierdza stronę (1 klik), potem jak wyżej. */
  | 'confirm_website'
  /** Zapisany adres lub warianty domen: bezpłatne sprawdzenie (--fetch, bez Brave). */
  | 'free_fetch_check'
  /** Słabe sygnały: niski priorytet przeglądu. */
  | 'low_priority_review'
  /** Brak darmowych tropów: jedno zapytanie Brave (koszt) po zgodzie. */
  | 'paid_search_after_approval'
  /** Brak dowodów / odrzucone / niski priorytet filtra: bez działania. */
  | 'none';

/** Klasa docelowa odzyskiwania (raport, panel). NEEDS_EXTERNAL_SEARCH = brak darmowych tropów, tylko płatne wyszukiwanie po zgodzie. */
export type RecoveryClass = 'CONFIRMED' | 'PROBABLE' | 'REVIEW' | 'REJECT' | 'NEEDS_EXTERNAL_SEARCH';

export function recoveryClass(row: Pick<ReevaluationRow, 'category' | 'proposal'>): RecoveryClass {
  if (row.category === 'CONFIRMED' || row.category === 'PROBABLE' || row.category === 'REVIEW') return row.category;
  if (row.proposal === 'needs_paid_search') return 'NEEDS_EXTERNAL_SEARCH';
  // Darmowy trop jeszcze niesprawdzony (tryb offline) – do przeglądu po --fetch, nie odrzucamy.
  if (row.proposal === 'needs_fetch') return 'REVIEW';
  return 'REJECT';
}

export interface RecoveryItem {
  recoveryClass: RecoveryClass;
  candidateId: string;
  name: string;
  status: string;
  category: ReevaluationRow['category'];
  domain: string | null;
  url: string | null;
  score: number | null;
  hardEvidence: string[];
  action: RecoveryAction;
  priority: number;
  reason: string;
}

const ACTION_PRIORITY: Record<RecoveryAction, number> = {
  approve_promotion: 1,
  confirm_website: 2,
  free_fetch_check: 3,
  low_priority_review: 4,
  paid_search_after_approval: 5,
  none: 9,
};

export function recoveryAction(row: ReevaluationRow): RecoveryAction {
  switch (row.proposal) {
    case 'recoverable_confirmed':
      return 'approve_promotion';
    case 'review_probable':
      return 'confirm_website';
    case 'needs_fetch':
      return 'free_fetch_check';
    case 'review_weak':
      return 'low_priority_review';
    case 'needs_paid_search':
      return 'paid_search_after_approval';
    default:
      return 'none';
  }
}

/** Lista odzyskiwania: posortowana wg akcji, potem punktów; pozycje 'none' tylko z includeNone. */
export function buildRecoveryList(rows: readonly ReevaluationRow[], options: { includeNone?: boolean } = {}): RecoveryItem[] {
  return rows
    .map((row) => {
      const action = recoveryAction(row);
      return {
        recoveryClass: recoveryClass(row),
        candidateId: row.id,
        name: row.name,
        status: row.status,
        category: row.category,
        domain: row.domain,
        url: row.url ?? null,
        score: row.score ?? null,
        hardEvidence: row.hardEvidence ?? [],
        action,
        priority: ACTION_PRIORITY[action],
        reason: row.reason,
      };
    })
    .filter((item) => options.includeNone || item.action !== 'none')
    .sort((a, b) => a.priority - b.priority || (b.score ?? -1) - (a.score ?? -1) || a.name.localeCompare(b.name));
}

/** CSV (UTF-8, cudzysłowy RFC 4180) do przeglądu w arkuszu. Formuły arkusza są neutralizowane (CSV injection). */
export function recoveryCsv(items: readonly RecoveryItem[]): string {
  const cell = (value: unknown) => {
    let text = value === null || value === undefined ? '' : Array.isArray(value) ? value.join(' ') : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };
  const header = ['priority', 'class', 'action', 'name', 'status', 'category', 'domain', 'url', 'score', 'hard_evidence', 'reason', 'candidate_id'];
  const lines = items.map((item) =>
    [item.priority, item.recoveryClass, item.action, item.name, item.status, item.category, item.domain, item.url, item.score, item.hardEvidence, item.reason, item.candidateId].map(cell).join(','),
  );
  return [header.join(','), ...lines].join('\r\n') + '\r\n';
}

export function countRecoveryClasses(items: readonly Pick<RecoveryItem, 'recoveryClass'>[]): Record<RecoveryClass, number> {
  const counts: Record<RecoveryClass, number> = { CONFIRMED: 0, PROBABLE: 0, REVIEW: 0, REJECT: 0, NEEDS_EXTERNAL_SEARCH: 0 };
  for (const item of items) counts[item.recoveryClass] += 1;
  return counts;
}
