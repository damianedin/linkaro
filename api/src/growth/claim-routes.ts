import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import { z } from 'zod';
import { ClaimError, OWNER_EDITABLE_FIELDS } from './claims.js';
import {
  applyOwnerUpdates,
  decideClaim,
  proposeOwnerUpdate,
  startEmailVerification,
  submitClaim,
  verifyByOfficer,
  verifyClaimCode,
} from './claims-store.js';

/**
 * Growth v2 / P6: HTTP „Claim your business”. Rejestrowane WYŁĄCZNIE przy CLAIMS_ENABLED=true (domyślnie false)
 * i gdy istnieje tabela business_claims (migracja 021). Brak formularza w panelu publicznym.
 *
 * Zabezpieczenia tras publicznych:
 *  - Origin musi być równy CLAIMS_ALLOWED_ORIGIN; bez konfiguracji trasy publiczne odpowiadają 403 (fail closed) – ochrona CSRF;
 *  - tylko JSON (Fastify odrzuca formularze 415), walidacja zod, pole-pułapka `website_url`, wymagana zgoda;
 *  - limity per IP (zgłoszenia, weryfikacje) i per zgłoszenie – w bazie (claim_rate_events), trwałe po restarcie;
 *    dodatkowo limit prób kodu w business_claims.verify_attempts;
 *  - ogólne odpowiedzi (bez ujawniania, czy firma istnieje lub dlaczego odrzucono).
 * Wysyłka kodu e-mailem: przez `ClaimCodeSender`; domyślnie brak (BLOCKED – wysyłka wymaga osobnej zgody),
 * wtedy zgłoszenie czeka na weryfikację przez admina (dyrektor CH / dokument).
 */

export interface ClaimCodeSender {
  send(to: string, code: string, expiresAt: Date): Promise<void>;
}

/** Limiter prób; llow rejestruje próbę, gdy jest dozwolona. */
export interface RateLimiter {
  allow(key: string): Promise<boolean> | boolean;
}

/** Limiter w pamięci procesu – tylko testy / awaryjnie (zeruje się po restarcie). */
export class WindowLimiter implements RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(private readonly limit: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}

  allow(key: string): boolean {
    const now = this.now();
    const recent = (this.hits.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.every((at) => now - at >= this.windowMs)) this.hits.delete(k);
    return true;
  }
}

/**
 * Limiter w bazie (claim_rate_events, migracja 021): trwały po restarcie i wspólny dla instancji.
 * Klucz zapisywany jako SHA-256 (bez jawnego IP). Blokada doradcza serializuje równoległe próby tego samego klucza.
 */
export class PgRateLimiter implements RateLimiter {
  constructor(private readonly pool: pg.Pool, private readonly bucket: 'submit' | 'verify_ip' | 'verify_claim', private readonly limit: number, private readonly windowMs: number) {}

  async allow(key: string): Promise<boolean> {
    const hash = createHash('sha256').update(`${this.bucket}:${key}`).digest('hex');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [hash]);
      const window = `${Math.ceil(this.windowMs / 1000)} seconds`;
      const used = Number((await client.query<{ n: string }>(
        `SELECT count(*) AS n FROM claim_rate_events WHERE bucket = $1 AND key_hash = $2 AND at > now() - $3::interval`,
        [this.bucket, hash, window],
      )).rows[0]?.n ?? 0);
      const ok = used < this.limit;
      if (ok) await client.query('INSERT INTO claim_rate_events (bucket, key_hash) VALUES ($1, $2)', [this.bucket, hash]);
      // Sprzątanie starych wpisów tego klucza (bez osobnego zadania).
      await client.query(`DELETE FROM claim_rate_events WHERE bucket = $1 AND key_hash = $2 AND at < now() - interval '2 days'`, [this.bucket, hash]);
      await client.query('COMMIT');
      return ok;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

export interface ClaimRoutesOptions {
  allowedOrigin: string | null;
  sender?: ClaimCodeSender | null;
  submitLimiter?: RateLimiter;
  verifyLimiter?: RateLimiter;
  verifyClaimLimiter?: RateLimiter;
  lookupLimiter?: RateLimiter;
  /** Katalog z claim.html / claim.js (publiczna strona Claim). */
  publicDir?: string;
  now?: () => Date;
}

const uuid = z.string().uuid();
const submitBody = z.object({
  company_id: uuid,
  name: z.string().trim().min(2).max(200),
  email: z.string().trim().email().max(320),
  role: z.string().trim().max(120).optional(),
  method: z.enum(['email_domain', 'companies_house_officer', 'manual_document']),
  consent: z.literal(true),
  website_url: z.string().max(0).optional(),
});
const verifyBody = z.object({ code: z.string().regex(/^\d{6}$/) });
const decisionBody = z.object({ approve: z.boolean(), decided_by: z.string().trim().min(2).max(100), note: z.string().trim().max(500).optional() });
const officerBody = z.object({ officers: z.array(z.string().trim().min(2).max(200)).min(1).max(50) });
const updateBody = z.object({ field: z.enum(OWNER_EDITABLE_FIELDS), value: z.string().max(2000) });
const applyBody = z.object({ decided_by: z.string().trim().min(2).max(100) });

const ACCEPTED = { status: 'received', message: 'Dziękujemy. Zgłoszenie zostanie sprawdzone.' };

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

export function claimRoutesEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.CLAIMS_ENABLED === 'true';
}

export async function claimsTableExists(pool: pg.Pool): Promise<boolean> {
  return (await pool.query<{ ok: boolean }>(`SELECT to_regclass('public.business_claims') IS NOT NULL AS ok`)).rows[0]?.ok === true;
}

export function registerClaimRoutes(app: FastifyInstance, pool: pg.Pool, guards: { admin: preHandlerHookHandler }, options: ClaimRoutesOptions): void {
  // Domyślnie limity w bazie (trwałe); w testach można wstrzyknąć WindowLimiter.
  const submitLimiter = options.submitLimiter ?? new PgRateLimiter(pool, 'submit', 5, 60 * 60_000);
  const verifyLimiter = options.verifyLimiter ?? new PgRateLimiter(pool, 'verify_ip', 10, 60 * 60_000);
  const verifyClaimLimiter = options.verifyClaimLimiter ?? new PgRateLimiter(pool, 'verify_claim', 10, 60 * 60_000);
  const now = options.now ?? (() => new Date());

  const publicGuard = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!options.allowedOrigin || request.headers.origin !== options.allowedOrigin) {
      return reply.code(403).send(errorBody('FORBIDDEN', 'Niedozwolone źródło żądania'));
    }
  };
  const handle = async (reply: FastifyReply, work: () => Promise<unknown>) => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ClaimError) return reply.code(409).send(errorBody('CLAIM', error.message));
      throw error;
    }
  };

  // Publiczna strona „Claim your business” (bezpłatna). Link: /claim?c=<company uuid>. Bez kodów e-mail: weryfikacja przez admina.
  const publicDir = options.publicDir ?? '/app/public';
  const lookupLimiter = options.lookupLimiter ?? new WindowLimiter(60, 60 * 60_000);
  app.get('/claim', async (_request, reply) => reply.type('text/html; charset=utf-8').send(await readFile(join(publicDir, 'claim.html'), 'utf8')));
  app.get('/claim.js', async (_request, reply) => reply.type('text/javascript; charset=utf-8').send(await readFile(join(publicDir, 'claim.js'), 'utf8')));
  // Minimum danych do potwierdzenia „to moja firma”: nazwa i miasto. Nieistniejąca firma = 404 bez szczegółów.
  app.get('/api/claims/company/:id', async (request, reply) => {
    const id = uuid.safeParse((request.params as { id?: string }).id);
    if (!id.success) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono'));
    if (!(await lookupLimiter.allow(request.ip))) return reply.code(429).send(errorBody('RATE_LIMIT', 'Zbyt wiele zapytań'));
    const row = (await pool.query<{ name: string; city: string | null }>('SELECT name, city FROM companies WHERE id = $1', [id.data])).rows[0];
    return row ? { name: row.name, city: row.city, claim: 'free', verification: 'manual' } : reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono'));
  });

  app.post('/api/claims', { preHandler: publicGuard }, async (request, reply) => {
    if (!(await submitLimiter.allow(request.ip))) return reply.code(429).send(errorBody('RATE_LIMIT', 'Zbyt wiele zgłoszeń, spróbuj później'));
    const parsed = submitBody.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    const input = parsed.data;
    try {
      const claimId = await submitClaim(pool, { companyId: input.company_id, name: input.name, email: input.email, role: input.role ?? null, method: input.method });
      let verification: 'code_sent' | 'manual' = 'manual';
      if (input.method === 'email_domain' && options.sender) {
        const { code, expiresAt } = await startEmailVerification(pool, claimId, now());
        await options.sender.send(input.email, code, expiresAt);
        verification = 'code_sent';
      }
      return reply.code(202).send({ ...ACCEPTED, claim_id: claimId, verification });
    } catch (error) {
      // Ogólna odpowiedź: nie ujawnia, czy firma istnieje, czy domena się zgadza, ani czy jest aktywne zgłoszenie.
      request.log.info({ reason: error instanceof Error ? error.message : 'error' }, 'claim not created');
      return reply.code(202).send(ACCEPTED);
    }
  });

  app.post('/api/claims/:id/verify', { preHandler: publicGuard }, async (request, reply) => {
    const id = uuid.safeParse((request.params as { id?: string }).id);
    const body = verifyBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    if (!(await verifyLimiter.allow(request.ip)) || !(await verifyClaimLimiter.allow(id.data))) return reply.code(429).send(errorBody('RATE_LIMIT', 'Zbyt wiele prób'));
    try {
      return { result: await verifyClaimCode(pool, id.data, body.data.code, now()) };
    } catch {
      return reply.code(409).send(errorBody('CLAIM', 'Weryfikacja niedostępna'));
    }
  });

  // Admin: lista, weryfikacja dyrektorem CH, decyzja, zmiany właściciela (wprowadzane przez admina), zastosowanie.
  app.get('/api/admin/claims', { preHandler: guards.admin }, async () => {
    const rows = await pool.query(
      `SELECT c.id, c.company_id, co.name AS company_name, c.claimant_name, c.claimant_email, c.method, c.status, c.verify_attempts,
              c.created_at, c.decided_by, c.decided_at,
              (SELECT count(*) FROM business_claim_updates u WHERE u.claim_id = c.id AND u.status = 'pending')::int AS pending_updates
         FROM business_claims c LEFT JOIN companies co ON co.id = c.company_id
        ORDER BY c.created_at DESC LIMIT 200`,
    );
    return { items: rows.rows };
  });

  const withId = (request: FastifyRequest) => uuid.safeParse((request.params as { id?: string }).id);

  app.post('/api/admin/claims/:id/officer-check', { preHandler: guards.admin }, async (request, reply) => {
    const id = withId(request);
    const body = officerBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    return handle(reply, async () => ({ verified: await verifyByOfficer(pool, id.data, body.data.officers) }));
  });

  app.post('/api/admin/claims/:id/decision', { preHandler: guards.admin }, async (request, reply) => {
    const id = withId(request);
    const body = decisionBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    return handle(reply, async () => {
      await decideClaim(pool, id.data, { approve: body.data.approve, decidedBy: body.data.decided_by, note: body.data.note });
      return { status: body.data.approve ? 'approved' : 'rejected' };
    });
  });

  app.post('/api/admin/claims/:id/updates', { preHandler: guards.admin }, async (request, reply) => {
    const id = withId(request);
    const body = updateBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    return handle(reply, async () => ({ update_id: await proposeOwnerUpdate(pool, id.data, body.data.field, body.data.value) }));
  });

  app.post('/api/admin/claims/:id/apply-updates', { preHandler: guards.admin }, async (request, reply) => {
    const id = withId(request);
    const body = applyBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    return handle(reply, async () => applyOwnerUpdates(pool, id.data, body.data.decided_by));
  });
}
