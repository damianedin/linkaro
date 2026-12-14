import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { collectGrowthMetrics } from './growth-metrics.js';
import { reevaluateCandidates } from './reevaluate.js';
import { buildRecoveryList } from './recovery.js';
import { findIdentities } from './identity-store.js';
import { normalizeChNumber } from './company-number.js';
import { PIPELINE_STAGES } from './pipeline.js';

/**
 * Growth v2: endpointy panelu (wyłącznie admin, wyłącznie ODCZYT). Rejestrowane tylko przy GROWTH_V2_ENABLED=true.
 *  GET /api/growth/metrics           – liczby do panelu (READ ONLY)
 *  GET /api/growth/recovery          – lista firm do odzyskania z zapisanych dowodów (offline: bez sieci, bez Brave, bez zapisu)
 *  GET /api/growth/identity?ch=&domain= – wyszukanie tożsamości (deduplikacja)
 *  GET /api/growth/pipeline          – etapy przepływu (HUMAN_APPROVAL obowiązkowe)
 * Nic tutaj nie zmienia danych, nie uruchamia discovery ani nie kontaktuje firm.
 */

const recoveryQuery = z.object({ limit: z.coerce.number().int().min(1).max(2000).default(500) });
const identityQuery = z.object({
  ch: z.string().trim().max(20).optional(),
  domain: z.string().trim().toLowerCase().regex(/^[a-z0-9.-]{3,253}$/).optional(),
}).refine((value) => value.ch || value.domain, 'ch albo domain');

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

export function growthRoutesEnabled(config: { growthV2Enabled?: boolean; growthV2ReadonlyApi?: boolean }): boolean {
  return config.growthV2Enabled === true || config.growthV2ReadonlyApi === true;
}

export function registerGrowthRoutes(app: FastifyInstance, pool: pg.Pool, guards: { admin: preHandlerHookHandler }): void {
  app.get('/api/growth/metrics', { preHandler: guards.admin }, async () => collectGrowthMetrics(pool));

  app.get('/api/growth/recovery', { preHandler: guards.admin }, async (request, reply) => {
    const parsed = recoveryQuery.safeParse(request.query ?? {});
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe parametry'));
    const summary = await reevaluateCandidates(pool, { limit: parsed.data.limit, databaseName: 'api', apply: false, fetcher: null });
    return { mode: summary.mode, total: summary.total, byProposal: summary.byProposal, items: buildRecoveryList(summary.rows) };
  });

  app.get('/api/growth/identity', { preHandler: guards.admin }, async (request, reply) => {
    const parsed = identityQuery.safeParse(request.query ?? {});
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Podaj ch albo domain'));
    const keys = [
      ...(parsed.data.ch && normalizeChNumber(parsed.data.ch) ? [{ type: 'ch_number' as const, value: normalizeChNumber(parsed.data.ch)!.canonical }] : []),
      ...(parsed.data.domain ? [{ type: 'domain' as const, value: parsed.data.domain.replace(/^www\./, '') }] : []),
    ];
    if (keys.length === 0) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowy numer CH'));
    return { matches: await findIdentities(pool, keys) };
  });

  app.get('/api/growth/pipeline', { preHandler: guards.admin }, async () => ({ stages: PIPELINE_STAGES, humanApprovalRequired: true }));
}
