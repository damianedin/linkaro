import type pg from 'pg';
import type { CompanyInput } from '../companies.js';
import { closePendingCandidates, pendingCandidateCount, stageHits } from '../candidates/store.js';
import { RateLimitedError, type CompanySearchSource, type SearchHit } from './sources.js';

export interface DiscoveryJob {
  id: string;
  source_code: string;
  sic_codes: string[];
  location: string | null;
  region_filter: string | null;
  target_count: number;
  status: string;
  sic_index: number;
  next_start_index: number;
  fetched_count: number;
  created_count: number;
  existing_count: number;
  filtered_count: number;
  duplicate_candidates_created: number;
}

export type RunOutcome =
  | { state: 'idle' }
  | { state: 'not_configured'; jobId: string }
  | { state: 'rate_limited'; jobId: string; retryAfterMs: number; job: DiscoveryJob }
  | { state: 'failed'; jobId: string; error: string; job: DiscoveryJob }
  /** Poczekalnia jest pełna albo kandydaci czekają na wzbogacenie; kolejne strony wymagają postępu promocji. */
  | { state: 'awaiting'; jobId: string; pagesFetched: number; job: DiscoveryJob }
  | { state: 'progress' | 'completed'; jobId: string; pagesFetched: number; job: DiscoveryJob };

export interface RunOptions {
  /** Maksymalna liczba stron w jednym wywołaniu (ogranicza czas odpowiedzi endpointu). */
  maxPages: number;
  pageSize: number;
  /** Zwraca źródło dla zadania; rzuca SourceNotConfiguredError, gdy klucz nie jest ustawiony. */
  sourceFor: (sourceCode: string) => CompanySearchSource;
  /** Źródła gotowe do pracy (np. companies_house tylko gdy klucz jest ustawiony). Zadania z innych źródeł czekają, nie blokują kolejki. */
  configuredSources: string[];
  now?: () => Date;
}

/** Dopasowanie regionu (lokalizacja ze zlecenia) do danych adresowych firmy; bez rozróżniania wielkości liter. */
export function matchesRegion(hit: SearchHit, filter: string | null): boolean {
  if (!filter) return true;
  const needle = filter.toLowerCase();
  return [hit.region, hit.country, hit.locality].some((value) => value?.toLowerCase().includes(needle));
}

/**
 * Mapuje trafienie na dane firmy. Używane tylko do testów mapowania pochodzenia; zapis automatyczny
 * idzie przez poczekalnię (candidates/store.ts), a do `companies` tylko przez promocję po weryfikacji e-maila.
 */
export function toCompanyInput(hit: SearchHit, job: DiscoveryJob, retrievedAt: Date): CompanyInput {
  const city = [hit.locality, hit.region].filter((part): part is string => Boolean(part)).join(', ');
  return {
    sourceCode: job.source_code,
    sourceRef: hit.companyNumber,
    name: hit.companyName,
    companyNumber: hit.companyNumber,
    postcodeRaw: hit.postcode,
    city: city === '' ? null : city,
    acquiredAt: retrievedAt.toISOString().slice(0, 10),
    verificationStatus: 'needs_review',
    discoveryJobId: job.id,
    sourceUrl: hit.sourceUrl,
    sourceRetrievedAt: retrievedAt,
    sicCodes: hit.sicCodes,
  };
}

async function claimNextJob(pool: pg.Pool, configuredSources: string[]): Promise<DiscoveryJob | null> {
  const result = await pool.query<DiscoveryJob>(
    `UPDATE discovery_jobs
        SET status = 'running', started_at = COALESCE(started_at, now()), updated_at = now()
      WHERE id = (
        SELECT id FROM discovery_jobs
         WHERE status IN ('queued', 'running') AND source_code = ANY($1::text[])
         ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
      RETURNING id, source_code, sic_codes, location, region_filter, target_count, status, sic_index,
                next_start_index, fetched_count, created_count, existing_count, filtered_count,
                duplicate_candidates_created`,
    [configuredSources],
  );
  return result.rows[0] ?? null;
}

/** Najstarsze zlecenie, które można wykonać teraz; a jeśli takiego nie ma, najstarsze zablokowane (brak konfiguracji). */
async function peekJobs(
  pool: pg.Pool,
  configuredSources: string[],
): Promise<{ runnable: boolean; jobId: string } | null> {
  const runnable = await pool.query<{ id: string }>(
    `SELECT id FROM discovery_jobs
      WHERE status IN ('queued', 'running') AND source_code = ANY($1::text[])
      ORDER BY created_at LIMIT 1`,
    [configuredSources],
  );
  if (runnable.rows[0]) return { runnable: true, jobId: runnable.rows[0].id };
  const blocked = await pool.query<{ id: string }>(
    `SELECT id FROM discovery_jobs WHERE status IN ('queued', 'running') ORDER BY created_at LIMIT 1`,
  );
  return blocked.rows[0] ? { runnable: false, jobId: blocked.rows[0].id } : null;
}

async function reloadJob(pool: pg.Pool, jobId: string): Promise<DiscoveryJob> {
  const result = await pool.query<DiscoveryJob>(
    `SELECT id, source_code, sic_codes, location, region_filter, target_count, status, sic_index,
            next_start_index, fetched_count, created_count, existing_count, filtered_count,
            duplicate_candidates_created
       FROM discovery_jobs WHERE id = $1`,
    [jobId],
  );
  const job = result.rows[0];
  if (!job) throw new Error('Zadanie zniknęło z bazy');
  return job;
}

/**
 * Wykonuje najstarsze zlecenie (kolejka FIFO), stronicując źródło z zapisanym kursorem.
 * Trafienia trafiają do poczekalni; `created_count` liczy firmy faktycznie dodane do `companies` (promocja).
 * Liczba nowych kandydatów ogranicza się do brakującej liczby firm, więc poczekalnia nie rośnie ponad cel.
 * Zlecenie kończy się, gdy osiągnięto target_count dodanych firm albo wyczerpano kody SIC i poczekalnię.
 */
export async function runNextJob(pool: pg.Pool, options: RunOptions): Promise<RunOutcome> {
  const now = options.now ?? (() => new Date());
  const peek = await peekJobs(pool, options.configuredSources);
  if (!peek) return { state: 'idle' };
  if (!peek.runnable) return { state: 'not_configured', jobId: peek.jobId };

  const job = await claimNextJob(pool, options.configuredSources);
  if (!job) return { state: 'idle' };
  const source = options.sourceFor(job.source_code);

  let pagesFetched = 0;
  try {
    while (pagesFetched < options.maxPages) {
      const current = await reloadJob(pool, job.id);
      const remaining = current.target_count - current.created_count;
      if (remaining <= 0) return await finish(pool, current, 'completed', pagesFetched, now);

      const pending = await pendingCandidateCount(pool, job.id);
      if (current.sic_index >= current.sic_codes.length) {
        if (pending === 0) return await finish(pool, current, 'completed', pagesFetched, now);
        return await awaiting(pool, current, pagesFetched);
      }
      const capacity = remaining - pending;
      if (capacity <= 0) return await awaiting(pool, current, pagesFetched);

      const sicCode = current.sic_codes[current.sic_index] ?? '';
      const page = await source.search({
        sicCode,
        location: current.location,
        startIndex: current.next_start_index,
        size: Math.min(options.pageSize, capacity),
      });
      pagesFetched += 1;

      await savePage(pool, current, page.hits, page.totalResults, now(), capacity);
    }
    const latest = await reloadJob(pool, job.id);
    return { state: 'progress', jobId: job.id, pagesFetched, job: latest };
  } catch (error) {
    const latest = await reloadJob(pool, job.id);
    if (error instanceof RateLimitedError) {
      await pool.query(
        `UPDATE discovery_jobs SET status = 'queued', last_error = $2, updated_at = now() WHERE id = $1`,
        [job.id, 'rate_limited'],
      );
      return { state: 'rate_limited', jobId: job.id, retryAfterMs: error.retryAfterMs, job: latest };
    }
    const message = error instanceof Error ? error.message : 'nieznany błąd';
    await pool.query(
      `UPDATE discovery_jobs SET status = 'failed', last_error = $2, finished_at = now(), updated_at = now() WHERE id = $1`,
      [job.id, message.slice(0, 500)],
    );
    return { state: 'failed', jobId: job.id, error: message, job: await reloadJob(pool, job.id) };
  }
}

/** Zapisuje jedną stronę trafień do poczekalni i przesuwa kursor w tej samej transakcji. */
async function savePage(
  pool: pg.Pool,
  job: DiscoveryJob,
  hits: SearchHit[],
  totalResults: number,
  retrievedAt: Date,
  capacity: number,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const counts = await stageHits(client, job, hits, retrievedAt, capacity, (hit) =>
      matchesRegion(hit, job.region_filter),
    );

    const nextIndex = job.next_start_index + counts.processed;
    const sicExhausted = counts.processed === hits.length && (hits.length === 0 || nextIndex >= totalResults);
    const nextSicIndex = sicExhausted ? job.sic_index + 1 : job.sic_index;
    const nextStart = sicExhausted ? 0 : nextIndex;

    await client.query(
      `UPDATE discovery_jobs
          SET sic_index = $2,
              next_start_index = $3,
              fetched_count = fetched_count + $4,
              existing_count = existing_count + $5,
              filtered_count = filtered_count + $6,
              last_error = NULL,
              updated_at = now()
        WHERE id = $1`,
      [job.id, nextSicIndex, nextStart, counts.processed, counts.existing, counts.filtered],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function awaiting(pool: pg.Pool, job: DiscoveryJob, pagesFetched: number): Promise<RunOutcome> {
  return { state: 'awaiting', jobId: job.id, pagesFetched, job: await reloadJob(pool, job.id) };
}

async function finish(
  pool: pg.Pool,
  job: DiscoveryJob,
  status: 'completed',
  pagesFetched: number,
  now: () => Date,
): Promise<RunOutcome> {
  await closePendingCandidates(pool, job.id);
  await pool.query(
    `UPDATE discovery_jobs SET status = $2, finished_at = $3, updated_at = now() WHERE id = $1`,
    [job.id, status, now()],
  );
  await pool.query(
    `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('discovery', 'discovery_job_completed', NULL, $1)`,
    [JSON.stringify({ job_id: job.id, source_code: job.source_code, created: job.created_count })],
  );
  return { state: 'completed', jobId: job.id, pagesFetched, job: await reloadJob(pool, job.id) };
}
