import { identityMatchSql } from './suppression-identity.js';
import type pg from 'pg';

/**
 * Polityka kontaktu: firma może dostać wiadomość tylko, gdy przechodzi wszystkie kryteria.
 * Każda przyszła wysyłka MUSI najpierw wywołać contactBlockReason. Nic tu nie wysyła.
 * Dostępność adresu w sieci NIE jest zgodą na marketing (PECR, UK GDPR): to osobna decyzja, poza tym kodem.
 */
export type ContactBlockReason =
  | 'not_found'
  | 'fixture_source'
  | 'legal_rules_not_approved'
  | 'suppressed'
  | 'contact_hold'
  | 'not_approved'
  | 'no_verified_email'
  | 'not_verified';

export interface ContactFacts {
  exists: boolean;
  sourceCode: string | null;
  status: string | null;
  verificationStatus: string | null;
  contactHold: boolean;
  suppressed: boolean;
  hasEmail: boolean;
  /** Wartość LEGAL_RULES_APPROVED. Dopóki nie jest „true”, żadna wysyłka nie jest dozwolona. */
  legalRulesApproved: boolean;
}

/** Czysta reguła decyzyjna (osobno testowalna). Kolejność: najpierw twarde zakazy. */
export function evaluateContactability(facts: ContactFacts): ContactBlockReason | null {
  if (!facts.exists) return 'not_found';
  if (facts.sourceCode === 'fixture') return 'fixture_source';
  if (!facts.legalRulesApproved) return 'legal_rules_not_approved';
  if (facts.suppressed) return 'suppressed';
  if (facts.contactHold) return 'contact_hold';
  if (facts.status !== 'approved') return 'not_approved';
  if (!facts.hasEmail) return 'no_verified_email';
  if (facts.verificationStatus !== 'verified') return 'not_verified';
  return null;
}

/** Odczytuje fakty z bazy: firma, blokada ręczna i wykluczenie po adresie lub firmie. */
export async function contactBlockReason(
  db: pg.Pool | pg.PoolClient,
  companyId: string,
  legalRulesApproved: boolean,
): Promise<ContactBlockReason | null> {
  const { rows } = await db.query<{
    source_code: string;
    status: string;
    verification_status: string | null;
    contact_hold: boolean;
    has_email: boolean;
    suppressed: boolean;
  }>(
    `SELECT c.source_code, c.status, c.verification_status, c.contact_hold,
            (c.email IS NOT NULL) AS has_email,
            EXISTS (
              SELECT 1 FROM contact_suppressions s
               WHERE s.company_id = c.id
                  OR (c.email IS NOT NULL AND s.email_norm = lower(c.email))
            ) OR ${identityMatchSql('c.')} AS suppressed
       FROM companies c
      WHERE c.id = $1`,
    [companyId],
  );
  const row = rows[0];
  return evaluateContactability({
    exists: row !== undefined,
    sourceCode: row?.source_code ?? null,
    status: row?.status ?? null,
    verificationStatus: row?.verification_status ?? null,
    contactHold: row?.contact_hold ?? false,
    suppressed: row?.suppressed ?? false,
    hasEmail: row?.has_email ?? false,
    legalRulesApproved,
  });
}
