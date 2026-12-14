import type pg from 'pg';
import { insertCompany } from '../companies.js';
import { normalizeName, normalizePostcode } from '../normalize.js';
import type { SearchHit } from '../discovery/sources.js';
import { emailDomainOf, type PromotionEmail } from './decision.js';

/** Zlecenie discovery w zakresie potrzebnym do poczekalni (zob. DiscoveryJob w discovery/runner.ts). */
export interface StagingJob {
  id: string;
  source_code: string;
  target_count: number;
}

export type CandidateStatus =
  | 'pending'
  | 'promoted'
  | 'no_site'
  | 'unconfirmed_site'
  | 'no_email'
  | 'duplicate'
  | 'not_needed'
  | 'failed'
  | 'needs_review';

export interface CandidateRow {
  id: string;
  job_id: string | null;
  source_code: string;
  source_ref: string;
  name: string;
  name_norm: string;
  company_number: string | null;
  postcode: string | null;
  city: string | null;
  sic_codes: string[] | null;
  source_url: string | null;
  retrieved_at: Date;
}

export interface StagingCounts {
  processed: number;
  staged: number;
  existing: number;
  filtered: number;
}

/**
 * Zapisuje trafienia do poczekalni (nie do `companies`). Firma już obecna w `companies` (ten sam numer CH)
 * albo już w poczekalni jest liczona jako istniejąca. Zatrzymuje się po `limit` nowych kandydatach;
 * kursor zlecenia przesuwa się wyłącznie o przetworzone trafienia.
 */
export async function stageHits(
  client: pg.PoolClient,
  job: StagingJob,
  hits: SearchHit[],
  retrievedAt: Date,
  limit: number,
  accept: (hit: SearchHit) => boolean,
): Promise<StagingCounts> {
  const counts: StagingCounts = { processed: 0, staged: 0, existing: 0, filtered: 0 };
  for (const hit of hits) {
    if (counts.staged >= limit) break;
    counts.processed += 1;
    if (!accept(hit)) {
      counts.filtered += 1;
      continue;
    }
    const companyNumber = hit.companyNumber.toUpperCase();
    const { outward } = normalizePostcode(hit.postcode ?? undefined);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO discovery_candidates
         (job_id, source_code, source_ref, name, name_norm, company_number, postcode, postcode_outward,
          city, sic_codes, source_url, retrieved_at)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12
        WHERE NOT EXISTS (SELECT 1 FROM companies WHERE upper(company_number) = $6::text)
       ON CONFLICT (source_code, source_ref) DO NOTHING
       RETURNING id`,
      [
        job.id,
        job.source_code,
        hit.companyNumber,
        hit.companyName,
        normalizeName(hit.companyName),
        companyNumber,
        hit.postcode ?? null,
        outward,
        [hit.locality, hit.region].filter((part): part is string => Boolean(part)).join(', ') || null,
        hit.sicCodes ?? null,
        hit.sourceUrl ?? null,
        retrievedAt,
      ],
    );
    if (inserted.rowCount && inserted.rowCount > 0) counts.staged += 1;
    else counts.existing += 1;
  }
  return counts;
}

export async function pendingCandidateCount(db: pg.Pool | pg.PoolClient, jobId: string): Promise<number> {
  const result = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM discovery_candidates WHERE job_id = $1 AND status = 'pending'`,
    [jobId],
  );
  return result.rows[0]?.n ?? 0;
}

/** Oznacza kandydatów, których nie trzeba już wzbogacać (np. zlecenie osiągnęło cel). */
export async function closePendingCandidates(db: pg.Pool | pg.PoolClient, jobId: string): Promise<void> {
  await db.query(
    `UPDATE discovery_candidates SET status = 'not_needed', updated_at = now()
      WHERE job_id = $1 AND status = 'pending'`,
    [jobId],
  );
}

export async function setCandidateStatus(
  db: pg.Pool | pg.PoolClient,
  candidateId: string,
  status: CandidateStatus,
  lastError: string | null = null,
): Promise<void> {
  await db.query(
    `UPDATE discovery_candidates SET status = $2, last_error = $3, updated_at = now() WHERE id = $1`,
    [candidateId, status, lastError],
  );
}

/** Ponowienie po błędzie technicznym: backoff rośnie z liczbą prób; po limicie kandydat jest `failed`. */
export async function scheduleCandidateRetry(
  db: pg.Pool | pg.PoolClient,
  candidateId: string,
  attempts: number,
  maxAttempts: number,
  baseMinutes: number,
  message: string,
): Promise<void> {
  if (attempts >= maxAttempts) {
    await setCandidateStatus(db, candidateId, 'failed', message.slice(0, 500));
    return;
  }
  await db.query(
    `UPDATE discovery_candidates
        SET enrichment_next_at = now() + make_interval(mins => $2::int), last_error = $3, updated_at = now()
      WHERE id = $1`,
    [candidateId, baseMinutes * 2 ** Math.max(0, attempts - 1), message.slice(0, 500)],
  );
}

export type DuplicateReason = 'company_number' | 'email' | 'domain' | 'name_postcode';

export interface DuplicateKeys {
  companyNumber: string | null;
  email: string | null;
  domain: string | null;
  nameNorm: string;
  outward: string | null;
}

/**
 * Sprawdza `companies` przed promocją: numer CH, e-mail, domena (bez domen publicznych) albo nazwa z tym samym
 * kodem pocztowym. Zwraca pierwsze dopasowanie wraz z powodem.
 */
export async function findDuplicateCompany(
  db: pg.Pool | pg.PoolClient,
  keys: DuplicateKeys,
): Promise<{ id: string; reason: DuplicateReason } | null> {
  const result = await db.query<{ id: string; company_number: string | null; email: string | null; domain: string | null; name_norm: string; postcode_outward: string | null }>(
    `SELECT id, company_number, email, domain, name_norm, postcode_outward
       FROM companies
      WHERE ($1::text IS NOT NULL AND upper(company_number) = $1)
         OR ($2::text IS NOT NULL AND email = $2)
         OR ($3::text IS NOT NULL AND domain = $3)
         OR ($4::text IS NOT NULL AND $5::text IS NOT NULL AND name_norm = $4 AND postcode_outward = $5)
      ORDER BY created_at
      LIMIT 1`,
    [keys.companyNumber, keys.email, keys.domain, keys.nameNorm || null, keys.outward],
  );
  const row = result.rows[0];
  if (!row) return null;
  let reason: DuplicateReason = 'name_postcode';
  if (keys.companyNumber && row.company_number?.toUpperCase() === keys.companyNumber) reason = 'company_number';
  else if (keys.email && row.email === keys.email) reason = 'email';
  else if (keys.domain && row.domain === keys.domain) reason = 'domain';
  return { id: row.id, reason };
}

export interface SiteProof {
  url: string;
  domain: string;
  method: 'domain_guess' | 'search_provider';
  evidence: unknown;
  checkedPages: string[];
}

export type PromotionOutcome =
  | { outcome: 'promoted'; companyId: string }
  | { outcome: 'duplicate'; duplicateOf: string | null; reason: DuplicateReason }
  | { outcome: 'not_needed' };

/**
 * Jedyna automatyczna ścieżka zapisu do `companies`. Wymaga zweryfikowanego e-maila i potwierdzonej strony
 * (typy wymuszają obecność), sprawdza duplikaty i limit celu zlecenia w jednej transakcji, pod blokadą
 * na numer CH (lub nazwę), aby dwa równoległe kroki nie wstawiły tej samej firmy.
 */
export async function promoteCandidate(
  pool: pg.Pool,
  candidate: CandidateRow,
  site: SiteProof,
  email: PromotionEmail,
  retrievedAt: Date,
): Promise<PromotionOutcome> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`promote:${candidate.company_number ?? candidate.name_norm}`]);

    const { outward } = normalizePostcode(candidate.postcode ?? undefined);
    const duplicate = await findDuplicateCompany(client, {
      companyNumber: candidate.company_number,
      email: email.email,
      domain: site.domain,
      nameNorm: candidate.name_norm,
      outward,
    });
    if (duplicate) {
      await setCandidateStatus(client, candidate.id, 'duplicate', `duplikat: ${duplicate.reason}`);
      await client.query('COMMIT');
      return { outcome: 'duplicate', duplicateOf: duplicate.id, reason: duplicate.reason };
    }

    if (candidate.job_id) {
      const slot = await client.query(
        `UPDATE discovery_jobs SET created_count = created_count + 1, updated_at = now()
          WHERE id = $1 AND created_count < target_count RETURNING id`,
        [candidate.job_id],
      );
      if (slot.rowCount === 0) {
        await setCandidateStatus(client, candidate.id, 'not_needed');
        await client.query('COMMIT');
        return { outcome: 'not_needed' };
      }
    }

    const result = await insertCompany(client, {
      sourceCode: candidate.source_code,
      sourceRef: candidate.source_ref,
      name: candidate.name,
      emailRaw: email.email,
      website: site.url,
      postcodeRaw: candidate.postcode,
      city: candidate.city,
      companyNumber: candidate.company_number,
      verificationStatus: 'needs_review',
      discoveryJobId: candidate.job_id,
      sourceUrl: candidate.source_url,
      sourceRetrievedAt: candidate.retrieved_at,
      sicCodes: candidate.sic_codes,
    });
    if (!result.inserted) {
      await client.query('ROLLBACK');
      await setCandidateStatus(pool, candidate.id, 'duplicate', 'duplikat: konflikt źródła');
      return { outcome: 'duplicate', duplicateOf: null, reason: 'company_number' };
    }
    const companyId = (await client.query<{ id: string }>(
      'SELECT id FROM companies WHERE source_code = $1 AND source_ref = $2',
      [candidate.source_code, candidate.source_ref],
    )).rows[0]?.id;
    if (!companyId) throw new Error('Nie znaleziono wstawionej firmy');

    await client.query(
      `UPDATE companies
          SET enrichment_status = 'done', enrichment_next_at = now(), enrichment_attempts = 0,
              website_status = 'confirmed', website_retrieved_at = $2, website_source_url = $3, updated_at = now()
        WHERE id = $1`,
      [companyId, retrievedAt, site.url],
    );
    await client.query(
      `INSERT INTO company_websites (company_id, url, domain, method, confirmation, evidence, retrieved_at)
       VALUES ($1, $2, $3, $4, 'confirmed', $5, $6)
       ON CONFLICT (company_id, domain) DO NOTHING`,
      [companyId, site.url, site.domain, site.method, JSON.stringify(site.evidence), retrievedAt],
    );
    await client.query(
      `INSERT INTO company_emails
         (company_id, email, source_page_url, retrieved_at, kind, syntax_ok, mx_status, domain_match, match_level)
       VALUES ($1, $2, $3, $4, $5, true, $6, 'site_domain', 'strong')
       ON CONFLICT (company_id, email, source_page_url) DO NOTHING`,
      [companyId, email.email, email.sourcePageUrl, retrievedAt, email.kind, email.mxStatus],
    );
    await client.query(
      `UPDATE discovery_candidates SET status = 'promoted', promoted_company_id = $2, updated_at = now() WHERE id = $1`,
      [candidate.id, companyId],
    );
    await client.query(
      `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('enrichment', 'candidate_promoted', $1, $2)`,
      [companyId, JSON.stringify({ candidate_id: candidate.id, email_domain: emailDomainOf(email.email), site_domain: site.domain })],
    );
    await client.query('COMMIT');
    return { outcome: 'promoted', companyId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
