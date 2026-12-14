/**
 * BRAMKA JAKOŚCI przed główną bazą: DISCOVERED CANDIDATE != COMPANY. Ta sama granica co Contact Readiness w Company 360:
 * bez żadnego kanału kontaktu kandydat nie staje się leadem. Ze stroną, ale bez kontaktu – NEEDS_ENRICHMENT; bez strony
 * i kontaktu – odrzucony. Zostaje tylko lekki ślad (identity, powód, data). Ocena liczona od nowa przy każdym przebiegu,
 * więc nowy e-mail albo telefon ze źródła od razu przywraca kandydata. Nic nie jest zgadywane.
 */
import type pg from 'pg';

export type GateOutcome = 'ACCEPT' | 'NEEDS_ENRICHMENT' | 'NO_ACTIONABLE_CONTACT' | 'HUMAN_REVIEW';

export interface GateInput {
  email: string | null;
  /** Telefon tylko ze źródła, które podało go z dowodem (Companies House telefonów nie ma). */
  phone: string | null;
  facebook: string | null;
  instagram: string | null;
  website: string | null;
  /** Formularz kontaktowy wykryty na zweryfikowanej stronie. */
  contactForm: boolean;
  /** Sprzeczne numery CH między źródłami: nic nie łączymy i nic nie odrzucamy bez człowieka. */
  identityConflict?: boolean;
}

export function qualityGate(input: GateInput): GateOutcome {
  if (input.identityConflict) return 'HUMAN_REVIEW';
  if ([input.email, input.phone, input.facebook, input.instagram].some((value) => Boolean(value?.trim())) || input.contactForm) return 'ACCEPT';
  return input.website ? 'NEEDS_ENRICHMENT' : 'NO_ACTIONABLE_CONTACT';
}

export interface GatedCandidate { identity_key: string; ch_number: string | null; outcome: Exclude<GateOutcome, 'ACCEPT'>; sources: string[] }

/** Zapisuje ślad po odrzuconych; dla przyjętych usuwa wcześniejszy ślad (reaktywacja). */
export async function recordGate(pool: pg.Pool, rejected: readonly GatedCandidate[], acceptedKeys: readonly string[]): Promise<void> {
  for (const item of rejected) {
    await pool.query(
      `INSERT INTO candidate_gate (identity_key, ch_number, outcome, sources) VALUES ($1, $2, $3, $4)
       ON CONFLICT (identity_key) DO UPDATE SET outcome = EXCLUDED.outcome, sources = EXCLUDED.sources, checked_at = now()`,
      [item.identity_key, item.ch_number, item.outcome, item.sources],
    );
  }
  if (acceptedKeys.length) await pool.query('DELETE FROM candidate_gate WHERE identity_key = ANY($1)', [acceptedKeys]);
}
