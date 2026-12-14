import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Config } from '../config.js';
import { isFixtureSource } from '../company-source.js';
import { PoliteFetcher } from './fetcher.js';
import { TavilySearchProvider, type WebSearchProvider } from './search.js';
import { createBraveProvider } from '../growth/brave-budget.js';
import { checkMxRecords, prepareSearch, runEnrichmentBatch } from './runner.js';
import { runCandidateBatch } from './candidate-runner.js';
import { runQueueBatch } from './queue-runner.js';
import { OpenStreetMapLookup } from './osm-source.js';
import { decideWebsite, type WebsiteDecisionError } from './website-decision.js';

type Guard = (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

interface Guards {
  admin: Guard;
  ingest: Guard;
}

const DEFAULT_BATCH = 3;
const MAX_BATCH = 5;

const runBody = z.object({ batch_size: z.number().int().min(1).max(MAX_BATCH).default(DEFAULT_BATCH) });
const uuid = z.string().uuid();
const verificationDecision = z.object({ action: z.enum(['verify', 'reject']) });
const websiteDecisionBody = z.object({ action: z.enum(['accept', 'reject']), url: z.string().url().max(2000) });

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

/** Brave ma pierwszeństwo, gdy jest klucz; Tavily działa tylko przy jawnym TAVILY_ENABLED=true. Brak obu = bez wyszukiwarki. */
export function searchProviderFrom(config: Config, pool?: pg.Pool): WebSearchProvider | null {
  if (config.braveSearchApiKey) {
    // Wspólny budżet Brave (trwały licznik, limit miesięczny i dzienny). Bez puli: brak wyszukiwarki (fail closed).
    return pool ? createBraveProvider(config, pool) : null;
  }
  if (!config.tavilyEnabled || !config.tavilyApiKey) return null;
  return new TavilySearchProvider({ apiKey: config.tavilyApiKey });
}

/**
 * Wzbogacanie firm (strona WWW + publiczne e-maile). Wywoływane przez n8n (Bearer), tak jak discovery.
 * Ogranicznik: jedna partia naraz; kolejne partie przez `has_more`.
 */
export function registerEnrichmentRoutes(app: FastifyInstance, pool: pg.Pool, config: Config, guards: Guards): void {
  const fetcher = new PoliteFetcher();
  const searchProvider = searchProviderFrom(config, pool);
  const osmLookup = new OpenStreetMapLookup();
  let runInProgress = false;

  /**
   * Partie wzbogacania wywołuje n8n tokenem ingest (tak jak discovery). Pozostałe endpointy wzbogacania
   * (status, decyzje o kontakcie i stronie) wymagają konta admina. Przy wyłączonym Tavily partia działa
   * bez wyszukiwarki: tylko kandydaci domen z nazwy firmy, bez żadnego żądania do Tavily (także /usage).
   */
  app.post('/api/enrichment/run', { preHandler: guards.ingest }, async (request, reply) => {
    const parsed = runBody.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe parametry'));
    if (runInProgress) return reply.code(409).send(errorBody('BUSY', 'Wzbogacanie już trwa'));

    runInProgress = true;
    try {
      // Limit wyszukiwarki odczytywany raz na przebieg; obie ścieżki (firmy ręczne/CH i kandydaci) dzielą ten sam limit.
      const search = await prepareSearch(searchProvider);
      const deps = { pool, fetcher, search, checkMx: checkMxRecords, osm: osmLookup };
      const companies = await runEnrichmentBatch(deps, parsed.data.batch_size);
      const candidates = await runCandidateBatch(deps, parsed.data.batch_size);
      // Kolejka firm bez e-maila: przeniesienie do bazy dopiero po potwierdzeniu strony i e-maila.
      const queue = await runQueueBatch(deps, parsed.data.batch_size);
      return {
        claimed: companies.claimed + candidates.claimed + queue.claimed,
        websites_confirmed: companies.websitesConfirmed + candidates.sitesConfirmed,
        emails_stored: companies.emailsStored + candidates.promoted + queue.promoted,
        failed: companies.failed + candidates.failed + queue.failed,
        has_more: companies.hasMore || candidates.hasMore || queue.hasMore,
        queue: { claimed: queue.claimed, promoted: queue.promoted, not_found: queue.notFound, duplicates: queue.duplicates, failed: queue.failed },
        search_provider: searchProvider ? searchProvider.code : null,
      };
    } finally {
      runInProgress = false;
    }
  });

  app.get('/api/enrichment/status', { preHandler: guards.admin }, async () => {
    const result = await pool.query(
      `SELECT count(*) FILTER (WHERE enrichment_status = 'pending')::int AS pending,
              count(*) FILTER (WHERE enrichment_status = 'done')::int AS done,
              count(*) FILTER (WHERE enrichment_status = 'failed')::int AS failed,
              count(*) FILTER (WHERE website IS NOT NULL)::int AS with_website,
              count(*) FILTER (WHERE email IS NOT NULL)::int AS with_email,
              count(*) FILTER (WHERE email IS NOT NULL AND verification_status = 'needs_review')::int AS pending_review
         FROM companies WHERE source_code = 'companies_house'`,
    );
    return { companies_house: result.rows[0], search_provider: searchProvider ? searchProvider.code : null, legal_rules_approved: config.legalRulesApproved };
  });

  /**
   * Decyzja człowieka o adresie kontaktowym: zatwierdzenie ustawia verification_status = 'verified'
   * (wymagane przez bramkę kontaktu). Automat nigdy tego nie robi.
   */
  app.post<{ Params: { id: string } }>('/api/companies/:id/contact-verification', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = verificationDecision.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<{ source_code: string; email: string | null }>(
        'SELECT source_code, email FROM companies WHERE id = $1 FOR UPDATE',
        [id.data],
      );
      const company = found.rows[0];
      if (!company) {
        await client.query('ROLLBACK');
        return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono firmy'));
      }
      if (isFixtureSource(company.source_code)) {
        await client.query('ROLLBACK');
        return reply.code(409).send(errorBody('FIXTURE_READ_ONLY', 'Dane testowe są tylko do odczytu'));
      }
      if (!company.email) {
        await client.query('ROLLBACK');
        return reply.code(422).send(errorBody('NO_EMAIL', 'Firma nie ma adresu e-mail do weryfikacji'));
      }

      const verified = body.data.action === 'verify';
      const status = verified ? 'verified' : 'rejected';
      await client.query(
        `UPDATE companies SET verification_status = $2, updated_at = now() WHERE id = $1`,
        [id.data, status],
      );
      await client.query(
        `UPDATE company_emails SET review_status = $3 WHERE company_id = $1 AND email = $2`,
        [id.data, company.email, verified ? 'accepted' : 'rejected'],
      );
      await client.query(
        `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', $1, $2, $3)`,
        [`contact_${status}`, id.data, JSON.stringify({ email_domain: company.email.split('@')[1] ?? null })],
      );
      await client.query('COMMIT');
      return { id: id.data, verification_status: status };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  registerWebsiteDecisionRoute(app, pool, guards);
}

const WEBSITE_DECISION_STATUS: Record<WebsiteDecisionError, number> = {
  NOT_PROBABLE: 409,
  WEBSITE_ALREADY_SET: 409,
  DOMAIN_MISMATCH: 409,
};

/**
 * Ręczna decyzja o kandydacie „probable” (strona z dopasowaniem nazwy i kodu pocztowego, bez numeru firmy).
 * Akceptacja ustawia website_status = 'confirmed' i zapisuje wpis audytu website_accepted_manually;
 * odrzucenie ustawia 'not_found' i zapisuje website_rejected_manually. Żadna z decyzji nie zbiera e-maili.
 */
function registerWebsiteDecisionRoute(app: FastifyInstance, pool: pg.Pool, guards: Guards): void {
  app.post<{ Params: { id: string } }>('/api/companies/:id/website-decision', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = websiteDecisionBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<{ source_code: string; website_status: string; website: string | null; domain: string | null }>(
        'SELECT source_code, website_status, website, domain FROM companies WHERE id = $1 FOR UPDATE',
        [id.data],
      );
      const company = found.rows[0];
      if (!company) {
        await client.query('ROLLBACK');
        return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono firmy'));
      }
      if (isFixtureSource(company.source_code)) {
        await client.query('ROLLBACK');
        return reply.code(409).send(errorBody('FIXTURE_READ_ONLY', 'Dane testowe są tylko do odczytu'));
      }

      const candidateRow = await client.query<{ url: string; domain: string; evidence: Record<string, unknown> }>(
        `SELECT url, domain, evidence FROM company_websites
          WHERE company_id = $1 AND url = $2 AND confirmation = 'probable'`,
        [id.data, body.data.url],
      );
      const candidate = candidateRow.rows[0];
      if (!candidate) {
        await client.query('ROLLBACK');
        return reply.code(404).send(errorBody('CANDIDATE_NOT_FOUND', 'Nie ma takiego kandydata „probable” dla tej firmy'));
      }

      const decision = decideWebsite(
        { websiteStatus: company.website_status, website: company.website, domain: company.domain },
        candidate,
        body.data.action,
      );
      if (!decision.ok) {
        await client.query('ROLLBACK');
        return reply.code(WEBSITE_DECISION_STATUS[decision.code]).send(errorBody(decision.code, 'Decyzja niedozwolona dla tego stanu firmy'));
      }

      const retrievedAt = new Date();
      const audit = JSON.stringify({
        url: candidate.url,
        domain: candidate.domain,
        previous_status: company.website_status,
        evidence: candidate.evidence,
      });

      if (decision.setWebsite) {
        await client.query(
          `UPDATE companies
              SET website_status = 'confirmed', website = $2, website_source_url = $2, website_retrieved_at = $3,
                  domain = COALESCE($4, domain), updated_at = now()
            WHERE id = $1`,
          [id.data, decision.setWebsite.website, retrievedAt, decision.setDomain],
        );
        await client.query(
          `INSERT INTO company_contact_history (company_id, field, action, old_value, new_value, source_url, retrieved_at)
           VALUES ($1, 'website', 'set', NULL, $2, $2, $3)`,
          [id.data, decision.setWebsite.website, retrievedAt],
        );
        if (decision.setDomain) {
          await client.query(
            `INSERT INTO company_contact_history (company_id, field, action, old_value, new_value, source_url, retrieved_at)
             VALUES ($1, 'domain', 'set', NULL, $2, $3, $4)`,
            [id.data, decision.setDomain, decision.setWebsite.website, retrievedAt],
          );
        }
      } else {
        await client.query(
          `UPDATE companies SET website_status = 'not_found', updated_at = now() WHERE id = $1`,
          [id.data],
        );
      }

      await client.query(
        `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', $1, $2, $3)`,
        [decision.auditAction, id.data, audit],
      );
      await client.query('COMMIT');
      return {
        id: id.data,
        website_status: decision.websiteStatus,
        website: decision.setWebsite?.website ?? company.website,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
