import type pg from 'pg';
import { detectDuplicates } from './dedupe.js';
import { nameSimilarity } from './duplicate-score.js';
import { domainOf, isFreeEmailDomain, normalizeEmail, normalizeName, normalizePostcode } from './normalize.js';

/** Dane wejściowe firmy z dowolnego źródła. Surowe wartości są przekazywane bez zmian; normalizacja odbywa się tutaj. */
export interface CompanyInput {
  sourceCode: string;
  sourceRef: string;
  name: string;
  emailRaw?: string | null;
  phone?: string | null;
  website?: string | null;
  /** Strona FB w zapisie kanonicznym (normalizeFacebookUrl). */
  facebookUrl?: string | null;
  postcodeRaw?: string | null;
  city?: string | null;
  companyNumber?: string | null;
  /** Data pozyskania (YYYY-MM-DD); NULL oznacza brak znanej daty. */
  acquiredAt?: string | null;
  verificationStatus?: 'needs_review' | null;
  discoveryJobId?: string | null;
  sourceUrl?: string | null;
  sourceRetrievedAt?: Date | null;
  sicCodes?: string[] | null;
  /** Notatka administratora (tylko ręcznie dodane firmy). */
  notes?: string | null;
  /** Branża jako tekst (słownik industries nie jest zasilony); tylko ręcznie dodane firmy. */
  industryLabel?: string | null;
}

export interface InsertCompanyResult {
  inserted: boolean;
  duplicateCandidatesCreated: number;
  /** Powód pominięcia: brak e-maila i brak solidnej tożsamości, numer CH już w kolejce albo duplikat. */
  skipped?: 'no_identity' | 'queued' | 'duplicate';
}

/** Firma bez e-maila trafia do kolejki z jednym z tych powodów (CHECK w migracjach 011 i 013). */
export type QueueReason = 'no_email_companies_house' | 'no_email_manual';

/**
 * Zapisuje firmę bez e-maila w kolejce `companies_awaiting_contact`, skąd automat przeniesie ją do bazy po znalezieniu
 * potwierdzonego adresu. Idempotentnie po (source_code, source_ref). Wywołanie w transakcji klienta.
 */
export async function insertQueuedCompany(client: pg.PoolClient, input: CompanyInput, reason: QueueReason): Promise<string | null> {
  const website = input.website?.trim() || null;
  const domain = domainOf(null, website ?? undefined);
  const { postcode, outward } = normalizePostcode(input.postcodeRaw ?? undefined);
  const result = await client.query<{ id: string }>(
    `INSERT INTO companies_awaiting_contact
       (source_code, source_ref, name, name_norm, phone, domain, website, postcode, postcode_outward, city,
        company_number, verification_status, discovery_job_id, source_url, source_retrieved_at, sic_codes,
        notes, industry_label, moved_reason, facebook_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      input.sourceCode,
      input.sourceRef,
      input.name,
      normalizeName(input.name),
      input.phone ?? null,
      domain,
      website,
      postcode,
      outward,
      input.city ?? null,
      input.companyNumber ?? null,
      input.verificationStatus ?? null,
      input.discoveryJobId ?? null,
      input.sourceUrl ?? null,
      input.sourceRetrievedAt ?? null,
      input.sicCodes ?? null,
      input.notes ?? null,
      input.industryLabel ?? null,
      reason,
      input.facebookUrl ?? null,
    ],
  );
  return result.rows[0]?.id ?? null;
}

/**
 * Wstawia firmę (status pending) idempotentnie po (source_code, source_ref) i zgłasza kandydatów na duplikaty.
 * Nic nie jest scalane ani usuwane. Wywołanie w transakcji klienta.
 */
export async function insertCompany(client: pg.PoolClient, input: CompanyInput): Promise<InsertCompanyResult> {
  const email = normalizeEmail(input.emailRaw ?? undefined);
  const website = input.website?.trim() || null;
  const domain = domainOf(email, website ?? undefined);
  const sharedDomain = domain && !isFreeEmailDomain(domain) ? domain : null;
  const nameNorm = normalizeName(input.name);
  const { postcode, outward } = normalizePostcode(input.postcodeRaw ?? undefined);

  // E-mail nie jest warunkiem istnienia firmy (migracja 026). Bez adresu wymagana jest jednak solidna tożsamość:
  // numer Companies House albo ręczne dodanie przez człowieka.
  const companyNumber = input.companyNumber?.trim() || null;
  if (!email && !companyNumber && input.sourceCode !== 'manual') {
    return { inserted: false, duplicateCandidatesCreated: 0, skipped: 'no_identity' };
  }

  if (email) {
    // Blokada na poziomie transakcji: dwa równoległe wstawienia tego samego e-maila czekają na siebie (pg_advisory_xact_lock).
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`company-email:${email}`]);
    // Pewny duplikat (ten sam e-mail i podobna nazwa) nie trafia do bazy; decyzja jest zwracana do historii wywołującego.
    const sameEmail = await client.query<{ name: string }>('SELECT name FROM companies WHERE email = $1', [email]);
    if (sameEmail.rows.some((row) => nameSimilarity(row.name, input.name) >= 0.8)) {
      return { inserted: false, duplicateCandidatesCreated: 0, skipped: 'duplicate' };
    }
  } else {
    const identityKey = companyNumber ? `company_number:${companyNumber.toUpperCase()}` : `company-name:${nameNorm}:${outward ?? ''}`;
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [identityKey]);
    // Bez adresu duplikat rozpoznajemy po numerze CH albo nazwie z tym samym kodem pocztowym (ręczne dodanie
    // ma własne, szersze sprawdzenie z potwierdzeniem człowieka).
    if (input.sourceCode !== 'manual') {
      const same = await client.query(
        `SELECT 1 FROM companies
          WHERE upper(company_number) = upper($1)
             OR ($2::text <> '' AND name_norm = $2 AND $3::text IS NOT NULL AND postcode_outward = $3)
          LIMIT 1`,
        [companyNumber, nameNorm, outward],
      );
      if ((same.rowCount ?? 0) > 0) return { inserted: false, duplicateCandidatesCreated: 0, skipped: 'duplicate' };
    }
  }

  // Numer CH już w kolejce oczekujących: wyzwalacz bazy odrzuciłby wstawkę, więc pomijamy ją jako istniejącą.
  if (input.companyNumber && input.companyNumber.trim() !== '') {
    const queued = await client.query(
      "SELECT 1 FROM companies_awaiting_contact WHERE lower(company_number) = lower($1) LIMIT 1",
      [input.companyNumber.trim()],
    );
    if ((queued.rowCount ?? 0) > 0) return { inserted: false, duplicateCandidatesCreated: 0, skipped: 'queued' };
  }

  const inserted = await client.query<{ id: string }>(
    `INSERT INTO companies
       (source_code, source_ref, name, name_norm, email, email_raw, phone, domain, website,
        postcode, postcode_outward, city, company_number, acquired_at, acquired_at_status,
        verification_status, discovery_job_id, source_url, source_retrieved_at, sic_codes,
        notes, industry_label, facebook_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::date,
             CASE WHEN $14::date IS NULL THEN 'unknown' ELSE 'known' END,
             $15, $16, $17, $18, $19, $20, $21, $22)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      input.sourceCode,
      input.sourceRef,
      input.name,
      nameNorm,
      email,
      input.emailRaw ?? null,
      input.phone ?? null,
      domain,
      website,
      postcode,
      outward,
      input.city ?? null,
      input.companyNumber ?? null,
      input.acquiredAt ?? null,
      input.verificationStatus ?? null,
      input.discoveryJobId ?? null,
      input.sourceUrl ?? null,
      input.sourceRetrievedAt ?? null,
      input.sicCodes ?? null,
      input.notes ?? null,
      input.industryLabel ?? null,
      input.facebookUrl ?? null,
    ],
  );

  const companyId = inserted.rows[0]?.id;
  if (!companyId) return { inserted: false, duplicateCandidatesCreated: 0 };
  const duplicateCandidatesCreated = await detectDuplicates(client, companyId, email, sharedDomain, nameNorm, outward);
  return { inserted: true, duplicateCandidatesCreated };
}
