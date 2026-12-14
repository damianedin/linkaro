import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Config } from '../config.js';
import { runNextJob, type RunOutcome } from './runner.js';
import { CompaniesHouseSource, FixtureCompanySource, type CompanySearchSource } from './sources.js';
import { RequestLimiter } from './rate-limiter.js';

/** Companies House: ok. 2 żądania/s przy limicie 600 / 5 min; odstęp 600 ms zostawia zapas. */
const CH_MIN_INTERVAL_MS = 600;
const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 5;

const createJob = z.object({
  source: z.enum(['companies_house', 'fixture']).default('companies_house'),
  sic_codes: z.array(z.string().regex(/^\d{5}$/)).min(1).max(20),
  location: z.string().trim().min(2).max(100).optional(),
  region_filter: z.string().trim().min(2).max(100).optional(),
  target_count: z.number().int().min(1).max(5000),
});

const runBody = z.object({
  max_pages: z.number().int().min(1).max(20).default(DEFAULT_MAX_PAGES),
});

type Guard = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

interface Guards {
  admin: Guard;
  ingest: Guard;
}

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

/** Jedna instancja ogranicznika na proces: wszystkie zapytania do Companies House idą przez niego. */
export function registerDiscoveryRoutes(app: FastifyInstance, pool: pg.Pool, config: Config, guards: Guards): void {
  const limiter = new RequestLimiter(CH_MIN_INTERVAL_MS);
  const fixtureSource = new FixtureCompanySource();
  let runInProgress = false;

  const sourceFor = (sourceCode: string): CompanySearchSource => {
    if (sourceCode === 'fixture') return fixtureSource;
    if (!config.companiesHouseApiKey) throw new Error('Brak klucza Companies House');
    return new CompaniesHouseSource(config.companiesHouseApiKey, limiter);
  };
  const configuredSources = [
    ...(config.fixtureSourceEnabled ? ['fixture'] : []),
    ...(config.companiesHouseApiKey ? ['companies_house'] : []),
  ];

  app.post('/api/discovery/jobs', { preHandler: guards.admin }, async (request, reply) => {
    const parsed = createJob.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe zlecenie'));
    const body = parsed.data;
    if (body.source === 'fixture' && !config.fixtureSourceEnabled) {
      return reply.code(422).send(errorBody('FIXTURE_DISABLED', 'Dane testowe są wyłączone (ENABLE_FIXTURE_SOURCE)'));
    }
    const sicCodes = [...new Set(body.sic_codes)];

    const created = await pool.query<{ id: string }>(
      `INSERT INTO discovery_jobs (source_code, sic_codes, location, region_filter, target_count)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [body.source, sicCodes, body.location ?? null, body.region_filter ?? null, body.target_count],
    );
    const jobId = created.rows[0]?.id;
    await pool.query(
      `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', 'discovery_job_created', $1, $2)`,
      [jobId, JSON.stringify({ source: body.source, sic_codes: sicCodes, target_count: body.target_count })],
    );
    return reply.code(201).send({ id: jobId, status: 'queued', sic_codes: sicCodes });
  });

  /**
   * Codzienne zlecenie Companies House (n8n, Bearer). Parametry tylko z konfiguracji (AUTO_DISCOVERY_*).
   * Nic nie robi, gdy jakieś zlecenie czeka lub trwa; blokada doradcza wyklucza dwa równoległe utworzenia.
   */
  app.post('/api/discovery/auto', { preHandler: guards.ingest }, async (_request, reply) => {
    if (!config.companiesHouseApiKey) return reply.code(409).send(errorBody('NO_SOURCE', 'Brak klucza Companies House'));
    const auto = config.autoDiscovery;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtext('discovery_auto_job'))");
      const active = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM discovery_jobs WHERE status IN ('queued', 'running') ORDER BY created_at LIMIT 1`,
      );
      if (active.rows[0]) {
        await client.query('COMMIT');
        return { created: false, reason: 'active_job', job_id: active.rows[0].id, status: active.rows[0].status };
      }
      const created = await client.query<{ id: string }>(
        `INSERT INTO discovery_jobs (source_code, sic_codes, location, region_filter, target_count)
         VALUES ('companies_house', $1, NULL, $2, $3)
         RETURNING id`,
        [auto.sicCodes, auto.regionFilter, auto.targetCount],
      );
      const jobId = created.rows[0]?.id ?? null;
      await client.query(
        `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('n8n', 'discovery_job_auto_created', $1, $2)`,
        [jobId, JSON.stringify(auto)],
      );
      await client.query('COMMIT');
      return reply.code(201).send({ created: true, job_id: jobId, ...auto });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });

  app.get('/api/discovery/jobs', { preHandler: guards.admin }, async () => {
    const rows = await pool.query(
      `SELECT id, source_code, sic_codes, location, region_filter, target_count, status, created_count,
              existing_count, filtered_count, fetched_count, duplicate_candidates_created,
              last_error, created_at, started_at, finished_at
         FROM discovery_jobs ORDER BY created_at DESC LIMIT 100`,
    );
    return { items: rows.rows };
  });

  /**
   * Wywoływany przez n8n (Bearer). Wykonuje najstarsze zlecenie przez co najwyżej `max_pages` stron.
   * Wynik zwraca `has_more`, aby n8n mógł wywołać endpoint ponownie.
   */
  app.post('/api/discovery/run', { preHandler: guards.ingest }, async (request, reply) => {
    const parsed = runBody.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe parametry'));
    if (runInProgress) return reply.code(409).send(errorBody('BUSY', 'Wykonywanie zlecenia już trwa'));

    runInProgress = true;
    try {
      const outcome: RunOutcome = await runNextJob(pool, {
        maxPages: parsed.data.max_pages,
        pageSize: PAGE_SIZE,
        sourceFor,
        configuredSources,
      });
      return summarize(outcome);
    } finally {
      runInProgress = false;
    }
  });
}

function summarize(outcome: RunOutcome) {
  switch (outcome.state) {
    case 'idle':
      return { state: 'idle', has_more: false };
    case 'not_configured':
      return { state: 'not_configured', job_id: outcome.jobId, has_more: false, message: 'Brak klucza Companies House' };
    case 'rate_limited':
      return {
        state: 'rate_limited',
        job_id: outcome.jobId,
        retry_after_ms: outcome.retryAfterMs,
        has_more: false,
        job: outcome.job,
      };
    case 'failed':
      return { state: 'failed', job_id: outcome.jobId, error: outcome.error, has_more: false, job: outcome.job };
    case 'completed':
      return { state: 'completed', job_id: outcome.jobId, pages: outcome.pagesFetched, has_more: false, job: outcome.job };
    case 'progress':
      return { state: 'progress', job_id: outcome.jobId, pages: outcome.pagesFetched, has_more: true, job: outcome.job };
    case 'awaiting':
      return {
        state: 'awaiting_enrichment',
        job_id: outcome.jobId,
        pages: outcome.pagesFetched,
        has_more: false,
        job: outcome.job,
      };
  }
}
