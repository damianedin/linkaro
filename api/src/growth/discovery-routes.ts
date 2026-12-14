import { recordGate } from './quality-gate.js';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import type { Config } from '../config.js';
import { RequestLimiter } from '../discovery/rate-limiter.js';
import { PoliteFetcher, type PageFetcher } from '../enrichment/fetcher.js';
import { runDiscoveryJob, validateJobSpec, type DiscoveryCheckpoint, type DiscoveryDeps, type DiscoveryJobSpec, type QueuedLead, type WebsiteVerification } from './discovery-v2.js';
import type { FetchFailureInfo } from '../enrichment/fetcher.js';
import { scoreEvidence, type EvidenceCategory, type RejectReason, type ScoringPage } from './evidence-scorer.js';
import { fetchSitePages, type PageFetchOutcome } from './reevaluate.js';
import { hostOf } from './site-resolver.js';
import { loadApprovedLeadsExport } from './approved-leads-export.js';
import { createBraveProvider } from './brave-budget.js';
import { loadCompany360Source } from './company360-source.js';
import { decideLead, LeadDecisionError, leadQueue, leadSummary, leadTablesExist, upsertLeads } from './lead-store.js';
import { metaOptionsFromEnv, MetaPagesAdapter } from './meta-adapter.js';
import {
  BraveSource,
  CompaniesHouseSource,
  GooglePlacesSource,
  googlePlacesConfigFromEnv,
  isNotOwnWebsite,
  LinkaroSource,
  MetaSource,
  type FetchJson,
  type LinkaroCompanyRow,
} from './sources/adapters.js';
import { SourceRegistry } from './sources/registry.js';
import type { SourceId } from './sources/types.js';
import { detectWebsiteSignals } from './website-signals.js';

/**
 * Discovery v2 + kolejka leadów (HTTP, tylko admin). Rejestrowane WYŁĄCZNIE przy DISCOVERY_V2_ENABLED=true
 * i istniejących tabelach z migracji 023. Bez outreach: przebieg kończy się kolejką HUMAN_APPROVAL.
 *
 * Twarde zasady:
 *  - jeden aktywny przebieg naraz (indeks unikalny w bazie);
 *  - Brave tylko przy trwałym liczniku (GROWTH_V2_ENABLED=true → search_usage) i w budżecie joba; bez licznika braveBudget musi być 0;
 *  - Google Places tylko przy GOOGLE_PLACES_ENABLED + klucz z pliku + budżet > 0 (domyślnie zablokowane);
 *  - Meta tylko z tokenem (App Review) – inaczej BLOCKED;
 *  - wznowienie z punktu kontrolnego zapisanego w discovery_v2_runs.
 */

export function discoveryRoutesEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.DISCOVERY_V2_ENABLED === 'true';
}

const readSecretFile = (path: string): string | null => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
};

export function jsonFetcher(limiter?: RequestLimiter, timeoutMs = 15_000): FetchJson {
  return async (url, init) => {
    if (limiter) await limiter.acquire();
    const response = await fetch(url, { method: init?.method ?? 'GET', headers: { accept: 'application/json', ...init?.headers }, body: init?.body, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 429 && limiter) limiter.penalize(60_000);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
}

/** Firmy LINKARO po numerze CH (tylko odczyt). Kolumny zgodne z produkcyjną tabelą companies – sprawdza test na bazie. */
export async function loadLinkaroByCompanyNumber(pool: pg.Pool, companyNumber: string): Promise<LinkaroCompanyRow[]> {
  return (await pool.query<LinkaroCompanyRow>(
    `SELECT id, name, company_number, website, email, phone, postcode, city, website_status, facebook_url
       FROM companies WHERE upper(replace(company_number, ' ', '')) = upper(replace($1, ' ', '')) LIMIT 5`,
    [companyNumber],
  )).rows;
}

export interface DiscoveryEnvironment {
  registry: SourceRegistry;
  enrichSources: SourceId[];
  braveAvailable: boolean;
  placesBudget: number;
}

export function buildDiscoveryEnvironment(pool: pg.Pool, config: Config, env: NodeJS.ProcessEnv): DiscoveryEnvironment {
  const registry = new SourceRegistry();
  registry.register(new CompaniesHouseSource({ apiKey: config.companiesHouseApiKey, fetchJson: jsonFetcher(new RequestLimiter(600)) }));
  registry.register(new LinkaroSource({ load: async (query) => (query.companyNumber ? loadLinkaroByCompanyNumber(pool, query.companyNumber) : []) }));
  // Brave wyłącznie z trwałym licznikiem (fail closed); bez niego adapter jest niedostępny.
  const ledgerOn = config.growthV2Enabled === true && Boolean(config.braveSearchApiKey);
  const provider = ledgerOn ? createBraveProvider(config, pool) : null;
  registry.register(new BraveSource({
    client: provider ? {
      search: async (query) => {
        await provider.beginBatch();
        return (await provider.search(query, 5, { usage: { kind: 'site_search' } })).map((url) => ({ url }));
      },
    } : null,
  }));
  registry.register(new MetaSource(new MetaPagesAdapter(metaOptionsFromEnv(env, readSecretFile))));
  const places = googlePlacesConfigFromEnv(env, readSecretFile);
  registry.register(new GooglePlacesSource({ enabled: places.enabled && places.maxRequests > 0, apiKey: places.apiKey, fetchJson: jsonFetcher() }));
  return { registry, enrichSources: ['linkaro', 'meta', 'google_places', 'brave'], braveAvailable: provider !== null, placesBudget: places.maxRequests };
}

const VERIFY_RANK: Record<EvidenceCategory, number> = { CONFIRMED: 3, PROBABLE: 2, REVIEW: 1, REJECT: 0 };
/** Najwyżej tyle różnych domen na firmę (pobranie strony głównej + podstron z dowodami). */
export const MAX_VERIFIED_DOMAINS = 2;

/** Weryfikacja kandydatów stron przez evidence-scorer; strony pobiera PoliteFetcher (robots.txt, limit). */
/** Kod powodu REJECT z przyczyną fetchu; kod HTTP tylko dla robots i status (np. fetch_robots:403). */
export function fetchRejectReason(failure: FetchFailureInfo): RejectReason {
  if (failure.httpStatus !== undefined && (failure.reason === 'robots' || failure.reason === 'status')) return `fetch_${failure.reason}:${failure.httpStatus}`;
  return `fetch_${failure.reason}`;
}

export function websiteVerifierWith(fetchSite: (home: string, extraPaths: readonly string[]) => Promise<PageFetchOutcome>): NonNullable<DiscoveryDeps['verifyWebsite']> {
  return async ({ company, urls }) => {
    const hosts = new Map<string, string>();
    for (const url of urls) {
      const host = hostOf(url);
      if (host && !isNotOwnWebsite(host) && !hosts.has(host) && hosts.size < MAX_VERIFIED_DOMAINS) hosts.set(host, url);
    }
    let best: (WebsiteVerification & { pages: ScoringPage[] }) | null = null;
    for (const [host, url] of hosts) {
      const home = new URL(url.includes('://') ? url : `https://${url}`);
      const { pages, homeFailure } = await fetchSite(`${home.protocol}//${home.host}/`, home.pathname !== '/' ? [home.pathname] : []);
      const evidence = scoreEvidence({ company, domain: host, pages, source: 'brave' });
      // Brak strony głównej: rzeczywista przyczyna z fetchera (robots/status/timeout/…) zamiast ogólnego no_pages.
      const rejectReason = evidence.rejectReason === 'no_pages' && homeFailure ? fetchRejectReason(homeFailure) : evidence.rejectReason;
      const candidate = { url: `${home.protocol}//${home.host}/`, category: evidence.category, score: evidence.score, hardEvidence: evidence.hardEvidence, signals: null, rejectReason, pages };
      if (!best || VERIFY_RANK[candidate.category] > VERIFY_RANK[best.category] || (candidate.category === best.category && candidate.score > best.score)) best = candidate;
      if (best.category === 'CONFIRMED') break;
    }
    if (!best) return null;
    const homePage = best.pages[0];
    const signals = (best.category === 'CONFIRMED' || best.category === 'PROBABLE') && homePage
      ? detectWebsiteSignals({ url: homePage.url, html: homePage.html, responseMs: null })
      : null;
    const { pages: _pages, ...result } = best;
    return { ...result, signals };
  };
}

function websiteSignalsWith(fetcher: PageFetcher) {
  return async (business: { website: string | null }) => {
    if (!business.website) return null;
    const started = Date.now();
    const result = await fetcher.fetchHtml(new URL(business.website));
    return detectWebsiteSignals({ url: business.website, html: result.ok ? result.html : null, responseMs: result.ok ? Date.now() - started : null });
  };
}

const specSchema = z.object({
  segment: z.object({ label: z.string().trim().min(1).max(80), sicCodes: z.array(z.string()).min(1).max(20) }),
  location: z.object({ postcode: z.string().trim().max(10).optional(), city: z.string().trim().max(80).optional() }),
  maxCandidates: z.number().int(),
  maxPages: z.number().int(),
  braveBudget: z.number().int().default(0),
  dryRun: z.boolean().default(true),
  stop: z.object({ maxErrors: z.number().int().min(1).max(50).optional(), maxConsecutiveEmptyPages: z.number().int().min(1).max(10).optional(), maxDurationMs: z.number().int().min(10_000).max(2 * 3600_000).optional() }).optional(),
});
const startBody = z.object({ spec: specSchema, requested_by: z.string().trim().min(2).max(100) });
const decisionBody = z.object({ approve: z.boolean(), decided_by: z.string().trim().min(2).max(100) });

/** Podgląd dry-run do przeglądu przez człowieka (bez zapisu w kolejce leadów): najlepsze 50 wg wyniku. */
export function dryRunPreview(queued: readonly QueuedLead[], limit = 50) {
  return [...queued]
    .sort((a, b) => b.lead.tidyrow_lead_score - a.lead.tidyrow_lead_score)
    .slice(0, limit)
    .map(({ business, lead, findings }) => ({
      name: business.legal_name ?? business.trading_name,
      ch_number: business.ch_number,
      presence: business.presence ?? 'UNKNOWN',
      website_finding: findings.website,
      website_verification: findings.verification?.category ?? null,
      website_evidence_score: findings.verification?.score ?? null,
      website_reject_reason: findings.verification?.rejectReason ?? null,
      website_hard_evidence: findings.verification?.hardEvidence ?? [],
      facebook_finding: findings.facebook,
      potential_tidyrow_website_lead: business.potential_tidyrow_website_lead,
      human_approval_required: lead.human_approval_required,
      website: business.website,
      facebook: business.facebook,
      score: lead.tidyrow_lead_score,
      reasons: lead.lead_reasons,
      package: lead.recommended_package,
      price_from: lead.estimated_price_from,
      sources: business.sources,
    }));
}

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

export interface DiscoveryRoutesOptions {
  environment: DiscoveryEnvironment;
  fetcher?: PageFetcher;
  verifyWebsite?: DiscoveryDeps['verifyWebsite'];
}

export function registerDiscoveryRoutes(app: FastifyInstance, pool: pg.Pool, guards: { admin: preHandlerHookHandler }, options: DiscoveryRoutesOptions): void {
  const fetcher = options.fetcher ?? new PoliteFetcher();
  const { environment } = options;

  async function execute(runId: number, spec: DiscoveryJobSpec, resume?: DiscoveryCheckpoint): Promise<void> {
    await pool.query(`UPDATE discovery_v2_runs SET status = 'running', updated_at = now() WHERE id = $1`, [runId]);
    try {
      const result = await runDiscoveryJob(spec, {
        registry: environment.registry,
        enrichSources: environment.enrichSources.filter((id) => id !== 'brave' || spec.braveBudget > 0),
        websiteSignals: websiteSignalsWith(fetcher),
        verifyWebsite: options.verifyWebsite ?? websiteVerifierWith((home, extraPaths) => fetchSitePages(fetcher, home, extraPaths)),
        persist: async (leads, _checkpoint, gated) => {
          await upsertLeads(pool, leads, runId);
          await recordGate(pool, gated, leads.map((item) => item.business.key));
        },
        saveCheckpoint: async (checkpoint) => {
          await pool.query(`UPDATE discovery_v2_runs SET checkpoint = $2, updated_at = now() WHERE id = $1`, [runId, JSON.stringify(checkpoint)]);
        },
      }, resume);
      await pool.query(
        `UPDATE discovery_v2_runs SET status = 'stopped', stop_reason = $2, stages = $3, checkpoint = $4, updated_at = now() WHERE id = $1`,
        [runId, result.stop, JSON.stringify({ ...result.stages, conflicts: result.conflicts.length, dryRunQueued: spec.dryRun ? result.queued.length : 0, summary: result.summary, preview: spec.dryRun ? dryRunPreview(result.queued) : [] }), JSON.stringify(result.checkpoint)],
      );
    } catch (error) {
      await pool.query(`UPDATE discovery_v2_runs SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`, [runId, error instanceof Error ? error.message.slice(0, 500) : 'error']);
    }
  }

  app.get('/api/growth/discovery/sources', { preHandler: guards.admin }, async () => ({
    sources: environment.registry.list(),
    braveAvailable: environment.braveAvailable,
    googlePlacesBudget: environment.placesBudget,
  }));

  app.post('/api/growth/discovery/runs', { preHandler: guards.admin }, async (request, reply) => {
    const parsed = startBody.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowa specyfikacja'));
    const spec = parsed.data.spec as DiscoveryJobSpec;
    const invalid = validateJobSpec(spec);
    if (invalid.length) return reply.code(422).send(errorBody('VALIDATION', invalid.join('; ')));
    if (spec.braveBudget > 0 && !environment.braveAvailable) {
      return reply.code(409).send(errorBody('BRAVE_UNAVAILABLE', 'Brave wymaga trwałego licznika (GROWTH_V2_ENABLED=true) – ustaw braveBudget=0'));
    }
    let runId: number;
    try {
      runId = (await pool.query<{ id: string }>(
        `INSERT INTO discovery_v2_runs (spec, created_by) VALUES ($1, $2) RETURNING id`, [JSON.stringify(spec), parsed.data.requested_by],
      )).rows[0]!.id as unknown as number;
    } catch (error) {
      if ((error as { code?: string }).code === '23505') return reply.code(409).send(errorBody('RUN_ACTIVE', 'Inny przebieg Discovery v2 jest aktywny'));
      throw error;
    }
    void execute(Number(runId), spec);
    return reply.code(202).send({ run_id: Number(runId), status: 'queued', dry_run: spec.dryRun });
  });

  app.post('/api/growth/discovery/runs/:id/resume', { preHandler: guards.admin }, async (request, reply) => {
    const id = Number((request.params as { id?: string }).id);
    if (!Number.isInteger(id) || id < 1) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe id'));
    const run = (await pool.query<{ spec: DiscoveryJobSpec; checkpoint: DiscoveryCheckpoint | null; status: string }>(
      `SELECT spec, checkpoint, status FROM discovery_v2_runs WHERE id = $1`, [id],
    )).rows[0];
    if (!run) return reply.code(404).send(errorBody('NOT_FOUND', 'Brak przebiegu'));
    if (run.status !== 'stopped' && run.status !== 'failed') return reply.code(409).send(errorBody('RUN_STATE', `Przebieg w stanie ${run.status}`));
    try {
      await pool.query(`UPDATE discovery_v2_runs SET status = 'queued', error = NULL, updated_at = now() WHERE id = $1`, [id]);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') return reply.code(409).send(errorBody('RUN_ACTIVE', 'Inny przebieg Discovery v2 jest aktywny'));
      throw error;
    }
    void execute(id, run.spec, run.checkpoint ?? undefined);
    return reply.code(202).send({ run_id: id, status: 'queued' });
  });

  app.get('/api/growth/discovery/runs', { preHandler: guards.admin }, async () => ({
    items: (await pool.query(
      `SELECT id, spec, status, stop_reason, stages, created_by, error, created_at, updated_at,
              (checkpoint->>'candidates')::int AS candidates, (checkpoint->>'braveUsed')::int AS brave_used
         FROM discovery_v2_runs ORDER BY id DESC LIMIT 50`,
    )).rows,
  }));

  app.get('/api/growth/leads', { preHandler: guards.admin }, async (request) => {
    const query = request.query as { status?: string; limit?: string };
    const status = query.status === 'approved' || query.status === 'rejected' ? query.status : 'pending';
    return { items: await leadQueue(pool, { status, limit: Number(query.limit) || 200 }), summary: await leadSummary(pool) };
  });

  // HUMAN_APPROVAL → Tidyrow: WYŁĄCZNIE leady zaakceptowane przez człowieka (pending/rejected nigdy), po deduplikacji z LINKARO.
  // Tylko odczyt; konsument (Tidyrow growth-handoff) importuje, audytuje, wycenia i przygotowuje szkic – bez kontaktu.
  app.get('/api/growth/leads/export', { preHandler: guards.admin }, async () => ({
    version: 1,
    generated_at: new Date().toISOString(),
    ...(await loadApprovedLeadsExport(pool)),
    outreach: 'not_started',
  }));

  // Company 360: surowe rekordy LINKARO do wspólnego profilu firmy (tylko odczyt; agregator łączy je z Tidyrow).
  app.get('/api/company360/source', { preHandler: guards.admin }, async () => loadCompany360Source(pool));

  app.post('/api/growth/leads/:id/decision', { preHandler: guards.admin }, async (request, reply) => {
    const id = Number((request.params as { id?: string }).id);
    const body = decisionBody.safeParse(request.body);
    if (!Number.isInteger(id) || id < 1 || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    try {
      await decideLead(pool, id, { approve: body.data.approve, decidedBy: body.data.decided_by });
      // Akceptacja NIE uruchamia kontaktu: outreach pozostaje osobnym, ręcznym krokiem.
      return { id, status: body.data.approve ? 'approved' : 'rejected', outreach: 'not_started' };
    } catch (error) {
      if (error instanceof LeadDecisionError) return reply.code(409).send(errorBody('DECISION', error.message));
      throw error;
    }
  });
}

export async function registerDiscoveryIfEnabled(app: FastifyInstance, pool: pg.Pool, config: Config, guards: { admin: preHandlerHookHandler }): Promise<void> {
  if (!discoveryRoutesEnabled(process.env)) return;
  if (!(await leadTablesExist(pool))) {
    app.log.warn('DISCOVERY_V2_ENABLED=true, ale brak tabel migracji 023 – trasy Discovery v2 nie zostały zarejestrowane');
    return;
  }
  // Przebiegi przerwane restartem API: oznaczenie jako failed (wznowienie ręczne z punktu kontrolnego).
  await pool.query(`UPDATE discovery_v2_runs SET status = 'failed', error = 'przerwany restartem API', updated_at = now() WHERE status IN ('queued', 'running')`);
  registerDiscoveryRoutes(app, pool, guards, { environment: buildDiscoveryEnvironment(pool, config, process.env) });
}
