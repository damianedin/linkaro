import type pg from 'pg';
import { RECORD_IDENTITY_SQL, isDoNotContactReason } from './suppression-identity.js';

/** `internal_test`: rekord testowy właściciela. Blokuje cały kontakt firmy i oznacza jej wiadomości jako TEST. */
export type SuppressionReason = 'unsubscribed' | 'bounce' | 'manual_hold' | 'internal_test';

/**
 * Jedyne miejsce wypisu i wykluczenia po zwrocie: adres trafia na listę „nie wysyłać”.
 * Wypis dodatkowo ustawia blokadę kontaktu firmy. Niczego nie usuwa.
 */
export async function suppressContact(
  db: pg.Pool | pg.PoolClient,
  input: { email: string | null; companyId: string | null; reason: SuppressionReason },
): Promise<void> {
  if (input.email) {
    await db.query(
      `INSERT INTO contact_suppressions (email_norm, company_id, reason)
       VALUES (lower($1), $2, $3)
       ON CONFLICT (email_norm) DO NOTHING`,
      [input.email, input.companyId, input.reason],
    );
  }
  if (input.companyId && isDoNotContactReason(input.reason)) {
    // Tożsamość zostaje po firmie: ponowne odkrycie nie może wrócić jako świeży lead.
    await db.query(RECORD_IDENTITY_SQL, [input.companyId, input.reason]);
  }
  if (input.companyId && input.reason !== 'bounce') {
    await db.query('UPDATE companies SET contact_hold = true, updated_at = now() WHERE id = $1', [input.companyId]);
  }
}
