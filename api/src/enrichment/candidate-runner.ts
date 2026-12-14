import { decidePromotion, emailDomainOf, type PromotionEmail } from '../candidates/decision.js';
import {
  promoteCandidate,
  scheduleCandidateRetry,
  setCandidateStatus,
  type CandidateRow,
  type SiteProof,
} from '../candidates/store.js';
import { createEmailReview } from '../email-review/store.js';
import { findEmailWithoutSite } from './email-fallback.js';
import { BACKOFF_BASE_MINUTES, MAX_ATTEMPTS, collectEmails, findSite, type ClaimedCompany, type EnrichmentDeps } from './runner.js';

const LEASE_MINUTES = 20;

/** Powody pominięcia, przy których warto szukać e-maila bez strony. Duplikaty i inne nie wymagają tego. */
const FALLBACK_REASONS = new Set(['no_site', 'unconfirmed_site', 'no_email']);

export interface ClaimedCandidate extends CandidateRow {
  enrichment_attempts: number;
}

/**
 * Kandydaci z poczekalni: tylko zlecenia nadal aktywne (queued/running). Kandydat jest rezerwowany na czas
 * wzbogacania, a licznik prób rośnie przy każdym pobraniu, więc `scheduleCandidateRetry` zna numer próby.
 */
export const CANDIDATE_CLAIM_SQL = `
UPDATE discovery_candidates
   SET enrichment_attempts = enrichment_attempts + 1,
       enrichment_next_at = now() + make_interval(mins => $2::int),
       updated_at = now()
 WHERE id IN (
   SELECT c.id
     FROM discovery_candidates c
     JOIN discovery_jobs j ON j.id = c.job_id
    WHERE c.status = 'pending'
      AND c.enrichment_next_at <= now()
      AND j.status IN ('queued', 'running')
    ORDER BY c.enrichment_next_at, c.id
    FOR UPDATE OF c SKIP LOCKED
    LIMIT $1)
RETURNING id, job_id, source_code, source_ref, name, name_norm, company_number, postcode, city,
          sic_codes, source_url, retrieved_at, enrichment_attempts`;

/** Ilu kandydatów czeka TERAZ (termin minął, zlecenie aktywne). Zaplanowane ponowienia nie podtrzymują pętli. */
export const CANDIDATE_PENDING_SQL = `
SELECT count(*)::int AS n
  FROM discovery_candidates c
  JOIN discovery_jobs j ON j.id = c.job_id
 WHERE c.status = 'pending'
   AND c.enrichment_next_at <= now()
   AND j.status IN ('queued', 'running')`;

export interface CandidateBatchSummary {
  claimed: number;
  sitesConfirmed: number;
  promoted: number;
  failed: number;
  hasMore: boolean;
}

interface CandidateOutcome {
  siteConfirmed: boolean;
  promoted: boolean;
}

/** Wzbogacanie kandydatów: strona → e-mail z tej domeny → MX → decyzja → promocja (z kontrolą duplikatów i celu). */
export async function runCandidateBatch(deps: EnrichmentDeps, batchSize: number): Promise<CandidateBatchSummary> {
  const claimed = await deps.pool.query<ClaimedCandidate>(CANDIDATE_CLAIM_SQL, [batchSize, LEASE_MINUTES]);
  const summary: CandidateBatchSummary = {
    claimed: claimed.rowCount ?? 0,
    sitesConfirmed: 0,
    promoted: 0,
    failed: 0,
    hasMore: false,
  };

  for (const candidate of claimed.rows) {
    try {
      const outcome = await processCandidate(deps.pool, candidate, deps);
      if (outcome.siteConfirmed) summary.sitesConfirmed += 1;
      if (outcome.promoted) summary.promoted += 1;
    } catch (error) {
      summary.failed += 1;
      await scheduleCandidateRetry(
        deps.pool,
        candidate.id,
        candidate.enrichment_attempts,
        MAX_ATTEMPTS,
        BACKOFF_BASE_MINUTES,
        error instanceof Error ? error.message : 'Nieznany błąd',
      );
    }
  }

  const remaining = await deps.pool.query<{ n: number }>(CANDIDATE_PENDING_SQL);
  summary.hasMore = (remaining.rows[0]?.n ?? 0) > 0;
  return summary;
}

/** Kandydat nie ma adresu w `companies`, więc szukanie startuje od nazwy (bez zapisanej strony WWW). */
function asSearchTarget(candidate: ClaimedCandidate): ClaimedCompany {
  return {
    id: candidate.id,
    name: candidate.name,
    city: candidate.city,
    company_number: candidate.company_number,
    postcode: candidate.postcode,
    website: null,
    domain: null,
    email: null,
    enrichment_attempts: candidate.enrichment_attempts,
  };
}

async function processCandidate(
  pool: EnrichmentDeps['pool'],
  candidate: ClaimedCandidate,
  deps: EnrichmentDeps,
): Promise<CandidateOutcome> {
  const retrievedAt = new Date();
  const found = await findSite(asSearchTarget(candidate), deps);
  const site = found?.site ?? null;
  const siteConfirmed = site?.level === 'confirmed';

  const emails: PromotionEmail[] = [];
  if (site && siteConfirmed) {
    const siteDomain = site.domain.toLowerCase();
    const siteEmails = collectEmails(site).filter((item) => emailDomainOf(item.email) === siteDomain);
    if (siteEmails.length > 0) {
      const mxStatus = await deps.checkMx(siteDomain);
      for (const item of siteEmails) {
        emails.push({ email: item.email, sourcePageUrl: item.sourcePageUrl, kind: item.kind, mxStatus });
      }
    }
  }

  const decision = decidePromotion({
    site: site ? { level: site.level, domain: site.domain } : null,
    emails,
  });
  if (decision.action === 'skip') {
    // Brak potwierdzonej strony albo e-maila z jej domeny: szukamy adresu bez strony, ale zatwierdza go człowiek.
    const fallback = FALLBACK_REASONS.has(decision.reason) ? await findEmailWithoutSite(asSearchTarget(candidate), deps) : null;
    if (fallback) {
      await createEmailReview(pool, candidate.id, fallback);
      await setCandidateStatus(pool, candidate.id, 'needs_review');
      return { siteConfirmed, promoted: false };
    }
    await setCandidateStatus(pool, candidate.id, decision.reason);
    return { siteConfirmed, promoted: false };
  }
  if (!site) throw new Error('Brak potwierdzonej strony przy decyzji o promocji');

  const proof: SiteProof = {
    url: site.url,
    domain: site.domain,
    method: site.method,
    evidence: site.evidence,
    checkedPages: site.evidence.checkedPages,
  };
  const outcome = await promoteCandidate(pool, candidate, proof, decision.email, retrievedAt);
  return { siteConfirmed, promoted: outcome.outcome === 'promoted' };
}
