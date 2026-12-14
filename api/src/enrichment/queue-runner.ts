import type pg from 'pg';
import { decidePromotion, emailDomainOf, type PromotionEmail, type PromotionSkipReason } from '../candidates/decision.js';
import { findDuplicateCompany } from '../candidates/store.js';
import { normalizeEmail, normalizePostcode } from '../normalize.js';
import { MAX_ATTEMPTS, collectEmails, collectFacebook, findSite, type ClaimedCompany, type EnrichmentDeps, type SiteResult } from './runner.js';

/**
 * Kolejka firm bez e-maila (`companies_awaiting_contact`). Automat cyklicznie szuka oficjalnej strony i e-maila
 * tymi samymi regułami co dla nowych firm z Companies House. Firma trafia do `companies` tylko wtedy, gdy:
 * - strona jest potwierdzona (numer CH albo nazwa i kod pocztowy na stronie; zgadnięta domena nie wystarcza),
 * - e-mail pochodzi z tej strony i ma domenę strony, a domena przyjmuje pocztę (MX).
 * Przeniesienie zachowuje id firmy, numer CH, źródło i daty. Nic nie jest usuwane bez przeniesienia.
 */

/** Rezerwacja firmy na czas jednego przebiegu (po jej upływie inna partia może ją pobrać). */
const LEASE_MINUTES = 20;
/** Ponowne szukanie po 7, 14 dniach; po MAX_ATTEMPTS próbach firma zostaje w kolejce ze statusem `failed`. */
export const QUEUE_RETRY_BASE_DAYS = 7;

export const QUEUE_CLAIM_SQL = `
UPDATE companies_awaiting_contact
   SET enrichment_attempts = enrichment_attempts + 1,
       enrichment_next_at = now() + make_interval(mins => $2::int),
       updated_at = now()
 WHERE id IN (
   SELECT id FROM companies_awaiting_contact
    WHERE enrichment_status = 'pending'
      AND enrichment_next_at <= now()
    ORDER BY enrichment_next_at, id
    FOR UPDATE SKIP LOCKED
    LIMIT $1)
RETURNING id, name, city, company_number, postcode, website, domain, email, enrichment_attempts`;

export const QUEUE_PENDING_SQL = `
SELECT count(*)::int AS n FROM companies_awaiting_contact
 WHERE enrichment_status = 'pending' AND enrichment_next_at <= now()`;

export interface QueueBatchSummary {
  claimed: number;
  promoted: number;
  notFound: number;
  duplicates: number;
  failed: number;
  hasMore: boolean;
}

export type QueueOutcome =
  | { outcome: 'promoted'; companyId: string }
  | { outcome: 'not_found'; reason: PromotionSkipReason }
  | { outcome: 'duplicate'; duplicateOf: string; reason: string }
  | { outcome: 'gone' };

/** Termin kolejnej próby albo zamknięcie po ostatniej próbie. Błąd techniczny i brak e-maila liczą się tak samo. */
export async function scheduleQueueRetry(db: pg.Pool | pg.PoolClient, id: string, attempts: number, message: string): Promise<void> {
  const exhausted = attempts >= MAX_ATTEMPTS;
  await db.query(
    `UPDATE companies_awaiting_contact
        SET enrichment_status = CASE WHEN $2::boolean THEN 'failed' ELSE 'pending' END,
            enrichment_next_at = now() + make_interval(days => $3::int),
            enrichment_last_error = $4,
            updated_at = now()
      WHERE id = $1`,
    [id, exhausted, QUEUE_RETRY_BASE_DAYS * 2 ** Math.max(0, attempts - 1), message.slice(0, 500)],
  );
}

let companyColumnsCache: string[] | null = null;

/** Kolumny `companies` (kolejka ma te same plus moved_at i moved_reason). Odczyt raz na proces. */
async function companyColumns(client: pg.PoolClient): Promise<string[]> {
  if (companyColumnsCache) return companyColumnsCache;
  const result = await client.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'companies'
        AND column_name IN (SELECT column_name FROM information_schema.columns
                             WHERE table_schema = 'public' AND table_name = 'companies_awaiting_contact')
      ORDER BY ordinal_position`,
  );
  companyColumnsCache = result.rows.map((row) => row.column_name);
  return companyColumnsCache;
}

/**
 * Przenosi firmę z kolejki do `companies` w jednej transakcji: ten sam id, numer CH i historia; dopisany potwierdzony
 * e-mail i strona. Blokada doradcza ma ten sam klucz co wyzwalacz unikalności numeru CH (migracja 012).
 */
export async function promoteQueuedCompany(
  pool: pg.Pool,
  queuedId: string,
  site: SiteResult['site'],
  email: PromotionEmail,
  retrievedAt: Date,
  facebookUrl: string | null = null,
): Promise<QueueOutcome> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (
      await client.query<{ id: string; company_number: string | null; name_norm: string; postcode: string | null }>(
        'SELECT id, company_number, name_norm, postcode FROM companies_awaiting_contact WHERE id = $1 FOR UPDATE',
        [queuedId],
      )
    ).rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return { outcome: 'gone' };
    }
    const lockKey = row.company_number?.trim() ? `company_number:${row.company_number.trim().toUpperCase()}` : `promote:${row.name_norm}`;
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);

    const normalizedEmail = normalizeEmail(email.email);
    if (!normalizedEmail) throw new Error('Nieprawidłowy e-mail przy przenoszeniu z kolejki');
    const domain = site.domain.toLowerCase();

    const duplicate = await findDuplicateCompany(client, {
      companyNumber: row.company_number?.trim() ? row.company_number.trim().toUpperCase() : null,
      email: normalizedEmail,
      domain,
      nameNorm: row.name_norm,
      outward: normalizePostcode(row.postcode ?? undefined).outward,
    });
    if (duplicate) {
      await client.query(
        `UPDATE companies_awaiting_contact
            SET enrichment_status = 'skipped', enrichment_last_error = $2, updated_at = now()
          WHERE id = $1`,
        [queuedId, `duplikat firmy ${duplicate.id} (${duplicate.reason})`],
      );
      await client.query(
        `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('enrichment', 'queue_duplicate_found', $1, $2)`,
        [queuedId, JSON.stringify({ duplicate_of: duplicate.id, reason: duplicate.reason })],
      );
      await client.query('COMMIT');
      return { outcome: 'duplicate', duplicateOf: duplicate.id, reason: duplicate.reason };
    }

    const overrides: Record<string, string> = {
      email: '$2',
      email_raw: '$2',
      domain: '$3',
      website: '$4',
      website_status: `'confirmed'`,
      website_source_url: '$4',
      website_retrieved_at: '$5',
      email_source_url: '$6',
      email_retrieved_at: '$5',
      enrichment_status: `'done'`,
      enrichment_attempts: '0',
      enrichment_next_at: 'now()',
      enrichment_last_error: 'NULL',
      updated_at: 'now()',
      facebook_url: 'COALESCE(q.facebook_url, $7::text)',
    };
    const columns = await companyColumns(client);
    const selectList = columns.map((column) => overrides[column] ?? `q.${column}`).join(', ');
    await client.query(
      `INSERT INTO companies (${columns.join(', ')})
       SELECT ${selectList} FROM companies_awaiting_contact q WHERE q.id = $1`,
      [queuedId, normalizedEmail, domain, site.url, retrievedAt, email.sourcePageUrl, facebookUrl],
    );
    await client.query('DELETE FROM companies_awaiting_contact WHERE id = $1', [queuedId]);

    await client.query(
      `INSERT INTO company_websites (company_id, url, domain, method, confirmation, evidence, retrieved_at)
       VALUES ($1, $2, $3, $4, 'confirmed', $5, $6)
       ON CONFLICT (company_id, domain) DO NOTHING`,
      [queuedId, site.url, domain, site.method, JSON.stringify(site.evidence), retrievedAt],
    );
    await client.query(
      `INSERT INTO company_emails
         (company_id, email, source_page_url, retrieved_at, kind, syntax_ok, mx_status, domain_match, match_level)
       VALUES ($1, $2, $3, $4, $5, true, $6, 'site_domain', 'strong')
       ON CONFLICT (company_id, email, source_page_url) DO NOTHING`,
      [queuedId, normalizedEmail, email.sourcePageUrl, retrievedAt, email.kind, email.mxStatus],
    );
    await client.query(
      `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('enrichment', 'queue_company_promoted', $1, $2)`,
      [queuedId, JSON.stringify({ email_domain: emailDomainOf(normalizedEmail), site_domain: domain, site_url: site.url })],
    );
    await client.query('COMMIT');
    return { outcome: 'promoted', companyId: queuedId };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Jedna firma z kolejki: strona → e-maile z tej domeny → MX → decyzja → przeniesienie albo kolejny termin. */
export async function processQueuedCompany(company: ClaimedCompany, deps: EnrichmentDeps): Promise<QueueOutcome> {
  const retrievedAt = new Date();
  const found = await findSite(company, deps);
  const site = found?.site ?? null;

  const emails: PromotionEmail[] = [];
  if (site && site.level === 'confirmed') {
    const siteDomain = site.domain.toLowerCase();
    const siteEmails = collectEmails(site).filter((item) => emailDomainOf(item.email) === siteDomain);
    if (siteEmails.length > 0) {
      const mxStatus = await deps.checkMx(siteDomain);
      for (const item of siteEmails) emails.push({ email: item.email, sourcePageUrl: item.sourcePageUrl, kind: item.kind, mxStatus });
    }
  }

  const facebookUrl = collectFacebook(site);
  const decision = decidePromotion({ site: site ? { level: site.level, domain: site.domain } : null, emails });
  if (decision.action === 'skip') {
    // Bez e-maila firma zostaje w kolejce, ale znaleziona Strona FB jest zapisywana (kontakt przez Messenger).
    if (facebookUrl) {
      await deps.pool.query(
        'UPDATE companies_awaiting_contact SET facebook_url = $2, updated_at = now() WHERE id = $1 AND facebook_url IS NULL',
        [company.id, facebookUrl],
      );
    }
    await scheduleQueueRetry(deps.pool, company.id, company.enrichment_attempts, `nie znaleziono: ${decision.reason}`);
    return { outcome: 'not_found', reason: decision.reason };
  }
  if (!site) throw new Error('Brak potwierdzonej strony przy decyzji o przeniesieniu');
  return promoteQueuedCompany(deps.pool, company.id, site, decision.email, retrievedAt, facebookUrl);
}

export async function runQueueBatch(deps: EnrichmentDeps, batchSize: number): Promise<QueueBatchSummary> {
  const claimed = await deps.pool.query<ClaimedCompany>(QUEUE_CLAIM_SQL, [batchSize, LEASE_MINUTES]);
  const summary: QueueBatchSummary = { claimed: claimed.rowCount ?? 0, promoted: 0, notFound: 0, duplicates: 0, failed: 0, hasMore: false };

  for (const company of claimed.rows) {
    try {
      const result = await processQueuedCompany(company, deps);
      if (result.outcome === 'promoted') summary.promoted += 1;
      else if (result.outcome === 'not_found') summary.notFound += 1;
      else if (result.outcome === 'duplicate') summary.duplicates += 1;
    } catch (error) {
      summary.failed += 1;
      await scheduleQueueRetry(deps.pool, company.id, company.enrichment_attempts, error instanceof Error ? error.message : 'Nieznany błąd');
    }
  }

  const remaining = await deps.pool.query<{ n: number }>(QUEUE_PENDING_SQL);
  summary.hasMore = (remaining.rows[0]?.n ?? 0) > 0;
  return summary;
}
