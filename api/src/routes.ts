import { automationEnabled, registerControlRoutes } from './outreach/control.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Config } from './config.js';
import { insertCompany } from './companies.js';
import { COMPANY_SOURCES, isFixtureSource, sourceClause } from './company-source.js';
import { describeBlockers, findDeletionBlockers, isDeleteConfirmed } from './company-delete.js';
import { companyUpdateBody, toCompanyUpdateValues, websiteRejected } from './company-update.js';
import { applyManualEdit, applyManualVerify, MANUAL_ERROR_STATUS, ManualEditError, manualEditBody, manualVerifyBody } from './manual-edit.js';
import { audienceBlockers, AUDIENCE_LABEL } from './outreach/audience.js';
import { registerAutomationRoutes } from './outreach/automation-routes.js';
import { MANUAL_SOURCE_CODE, findManualDuplicates, manualCompanyBody, toCompanyInput } from './manual-company.js';
import { registerEmailReviewRoutes } from './email-review/routes.js';
import { normalizeFacebookUrl } from './facebook.js';
import { CSV_MAX_BYTES, IMPORT_FIELDS, emptyCounts, parseCompaniesCsv, runCsvImport, type ColumnMapping } from './csv-import.js';

/** Dopasowanie z panelu: tylko znane pola i numery kolumn; puste pola są pomijane. */
function sanitizeMapping(raw: Record<string, number | null>): ColumnMapping {
  const mapping: ColumnMapping = {};
  for (const field of IMPORT_FIELDS) {
    const column = raw[field];
    if (typeof column === "number") mapping[field] = column;
  }
  return mapping;
}
import { registerDiscoveryRoutes } from './discovery/routes.js';
import { registerOutreachRoutes } from './outreach/routes.js';
import { registerOutreachMessageRoutes } from './outreach/message-routes.js';
import { loadMessageSettings } from './outreach/message-preview.js';
import { followupDueSql, OutreachSendService } from './outreach/send-service.js';
import { registerEnrichmentRoutes } from './enrichment/routes.js';
import { growthRoutesEnabled, registerGrowthRoutes } from './growth/routes.js';
import { claimRoutesEnabled, claimsTableExists, registerClaimRoutes } from './growth/claim-routes.js';
import { discoveryRoutesEnabled, registerDiscoveryIfEnabled } from './growth/discovery-routes.js';
import { doNotContactSql, manualHoldSql } from './outreach/suppression-identity.js';

const uuid = z.string().uuid();

const queueQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const listQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  contact: z.enum(['all', 'has_email', 'no_email', 'has_website', 'has_facebook', 'pending_review', 'website_probable', 'do_not_contact', 'manual_hold']).default('all'),
  q: z.string().trim().max(100).optional(),
  source: z.enum(COMPANY_SOURCES).default('real'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const companyDecision = z.object({ action: z.enum(['approve', 'reject']) });
const companyDeletion = z.object({ confirm_name: z.string().trim().min(1).max(200) });
const duplicateDecision = z.object({ action: z.enum(['not_duplicate', 'confirmed']) });
const duplicateQuery = z.object({ status: z.enum(['open', 'not_duplicate', 'confirmed']).default('open') });

const ingestItem = z.object({
  source_ref: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  email: z.string().max(200).optional(),
  website: z.string().max(200).optional(),
  postcode: z.string().max(12).optional(),
  city: z.string().trim().max(100).optional(),
  company_number: z.string().trim().max(20).optional(),
  facebook: z.string().max(600).optional(),
});

const ingestBody = z.object({
  source_code: z.string().regex(/^[a-z0-9_]{2,50}$/),
  items: z.array(ingestItem).min(1).max(500),
});

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

/** Logowanie administratora: HTTP Basic. Wartość hasła nie jest logowana. */
function isAdmin(request: FastifyRequest, config: Config): boolean {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;
  const user = decoded.slice(0, separator);
  const password = decoded.slice(separator + 1);
  return safeEqual(user, 'admin') && safeEqual(password, config.adminPassword);
}

function requireAdmin(config: Config) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!isAdmin(request, config)) {
      // Bez await: FastifyReply jest thenable, await na nim czeka na wysłanie odpowiedzi (deadlock).
      reply.header('WWW-Authenticate', 'Basic realm="LINKARO MVP", charset="UTF-8"');
      return reply.code(401).send(errorBody('UNAUTHORIZED', 'Wymagane logowanie'));
    }
  };
}

function requireIngestToken(config: Config) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const header = request.headers.authorization;
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token || !safeEqual(token, config.ingestToken)) {
      return reply.code(401).send(errorBody('UNAUTHORIZED', 'Nieprawidłowy token'));
    }
  };
}

async function logActivity(
  db: pg.Pool | pg.PoolClient,
  actor: string,
  action: string,
  entityId: string | null,
  details: Record<string, unknown>,
): Promise<void> {
  await db.query(
    'INSERT INTO activity_log (actor, action, entity_id, details) VALUES ($1, $2, $3, $4)',
    [actor, action, entityId, JSON.stringify(details)],
  );
}

export function registerRoutes(app: FastifyInstance, pool: pg.Pool, config: Config): void {
  const admin = requireAdmin(config);
  const tokenOnly = requireIngestToken(config);
  // PAUZA automatyki: nowe działania biznesowe z n8n stoją; odbiór poczty, raport dla właściciela i synchronizacja działają.
  const PAUSABLE = new Set(['/api/discovery/auto', '/api/discovery/run', '/api/enrichment/run', '/api/outreach/auto/tick', '/api/ingest/companies']);
  const ingest = async (request: FastifyRequest, reply: FastifyReply) => {
    await tokenOnly(request, reply);
    if (reply.sent) return reply;
    if (PAUSABLE.has(request.routeOptions.url ?? '') && !(await automationEnabled(pool))) return reply.code(200).send({ skipped: 'automation_paused' });
  };

  app.get('/health', async () => ({ status: 'ok' }));

  app.get('/', { preHandler: admin }, async (_request, reply) => {
    const html = await readFile(config.panelHtmlPath, 'utf8');
    return reply.type('text/html; charset=utf-8').send(html);
  });

  // Skrypt panelu jest osobnym plikiem, bo CSP blokuje inline script.
  app.get('/app.js', { preHandler: admin }, async (_request, reply) => {
    const script = await readFile(join(dirname(config.panelHtmlPath), 'app.js'), 'utf8');
    return reply.type('text/javascript; charset=utf-8').send(script);
  });

  app.get('/api/companies', { preHandler: admin }, async (request, reply) => {
    const parsed = listQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe parametry'));
    const q = parsed.data;

    // Warunki statusu i wyszukiwania są wspólne dla listy i liczników; źródło dochodzi tylko do listy.
    const baseWhere: string[] = [];
    const baseParams: unknown[] = [];
    if (q.status) {
      baseParams.push(q.status);
      baseWhere.push(`status = $${baseParams.length}`);
    }
    const contactClauses: Record<typeof q.contact, string | null> = {
      all: null,
      has_email: 'email IS NOT NULL',
      no_email: 'email IS NULL',
      has_website: 'website IS NOT NULL',
      has_facebook: 'facebook_url IS NOT NULL',
      pending_review: "email IS NOT NULL AND verification_status = 'needs_review'",
      website_probable: "website_status = 'probable'",
      do_not_contact: doNotContactSql(''),
      manual_hold: manualHoldSql(''),
    };
    const contactSql = contactClauses[q.contact];
    if (contactSql) baseWhere.push(contactSql);
    if (q.q) {
      const escaped = q.q.replace(/[\\%_]/g, (m) => `\\${m}`);
      baseParams.push(`%${escaped}%`);
      baseWhere.push(`(name ILIKE $${baseParams.length} OR email ILIKE $${baseParams.length} OR domain ILIKE $${baseParams.length} OR facebook_url ILIKE $${baseParams.length})`);
    }

    const sourceWhere = sourceClause(q.source, `$${baseParams.length + 1}`);
    const listWhere = [...baseWhere, sourceWhere.sql];
    const listParams = [...baseParams, ...sourceWhere.params];
    const listWhereSql = `WHERE ${listWhere.join(' AND ')}`;

    const total = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM companies ${listWhereSql}`,
      listParams,
    );
    const limitIndex = listParams.length + 1;
    const rows = await pool.query(
      `SELECT c.id, c.name, c.email, c.website, c.domain, c.facebook_url, c.postcode, c.city, c.company_number, c.status, c.source_code,
              c.created_at, c.sic_codes, c.website_status, c.verification_status, c.email_source_url, c.contact_hold,
              s.send_status, s.send_sent_at, s.send_error,
              EXISTS (SELECT 1 FROM company_registrations r WHERE r.company_id = c.id) AS registered,
              (SELECT m.kind FROM inbox_messages m WHERE m.company_id = c.id AND m.kind <> 'auto_reply'
                ORDER BY m.received_at DESC LIMIT 1) AS inbox_kind,
              (SELECT u.sent_at FROM outreach_followups u WHERE u.company_id = c.id AND u.status = 'sent') AS followup_sent_at,
              ${followupDueSql('c')} AS followup_due
         FROM companies c
         LEFT JOIN LATERAL (
           SELECT o.status AS send_status, o.sent_at AS send_sent_at, o.error AS send_error
             FROM outreach_sends o
            WHERE o.company_id = c.id
            ORDER BY o.created_at DESC
            LIMIT 1
         ) s ON true
         ${listWhereSql}
        ORDER BY lower(c.name), c.id
        LIMIT $${limitIndex} OFFSET $${limitIndex + 1}`,
      [...listParams, q.limit, q.offset],
    );

    const baseWhereSql = baseWhere.length > 0 ? `WHERE ${baseWhere.join(' AND ')}` : '';
    const countsResult = await pool.query<{ real: number; legacy_base: number; companies_house: number; fixture: number }>(
      `SELECT count(*) FILTER (WHERE source_code <> 'fixture')::int AS real,
              count(*) FILTER (WHERE source_code = 'legacy_base')::int AS legacy_base,
              count(*) FILTER (WHERE source_code = 'companies_house')::int AS companies_house,
              count(*) FILTER (WHERE source_code = 'fixture')::int AS fixture
         FROM companies ${baseWhereSql}`,
      baseParams,
    );
    const queueCounts = await pool.query<{ queued: number; promoted_today: number }>(
      `SELECT (SELECT count(*) FROM companies_awaiting_contact)::int AS queued,
              (SELECT count(*) FROM activity_log
                WHERE action = 'queue_company_promoted' AND occurred_at >= date_trunc('day', now()))::int AS promoted_today`,
    );
    const counts = {
      ...(countsResult.rows[0] ?? { real: 0, legacy_base: 0, companies_house: 0, fixture: 0 }),
      queued: queueCounts.rows[0]?.queued ?? 0,
      promoted_today: queueCounts.rows[0]?.promoted_today ?? 0,
    };

    return {
      // „manual_only”: automat do tej firmy nie napisze (nie spółka albo prywatna skrzynka).
      items: rows.rows.map((row) => ({
        ...row,
        manual_only: audienceBlockers({ name: row.name, email: row.email, companyNumber: row.company_number }).map((code) => AUDIENCE_LABEL[code]),
      })),
      total: total.rows[0]?.n ?? 0,
      limit: q.limit,
      offset: q.offset,
      source: q.source,
      counts,
    };
  });

  /** Kolejka firm bez e-maila (tylko odczyt): stan wyszukiwania, liczba prób, termin kolejnej próby i powód. */
  app.get('/api/queue', { preHandler: admin }, async (request, reply) => {
    const parsed = queueQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe parametry'));
    const { limit, offset } = parsed.data;
    const rows = await pool.query(
      `SELECT id, name, city, postcode, company_number, website, enrichment_status, enrichment_attempts,
              enrichment_next_at, enrichment_last_error, moved_at, moved_reason
         FROM companies_awaiting_contact
        ORDER BY (enrichment_status = 'pending') DESC, enrichment_next_at, name
        LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    const summary = await pool.query<{ status: string; n: number }>(
      `SELECT enrichment_status AS status, count(*)::int AS n FROM companies_awaiting_contact GROUP BY 1`,
    );
    const byStatus = Object.fromEntries(summary.rows.map((row) => [row.status, row.n]));
    const total = summary.rows.reduce((sum, row) => sum + row.n, 0);
    return { items: rows.rows, total, limit, offset, by_status: byStatus };
  });

  app.get<{ Params: { id: string } }>('/api/companies/:id', { preHandler: admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowy identyfikator'));
    const company = await pool.query(
      `SELECT id, name, email, website, domain, facebook_url, postcode, postcode_outward, city, company_number,
              status, source_code, source_ref, acquired_at, acquired_at_status, created_at, updated_at,
              sic_codes, verification_status, contact_hold, website_status, website_source_url,
              website_retrieved_at, email_source_url, email_retrieved_at, source_url, source_retrieved_at,
              enrichment_status, enrichment_last_error
         FROM companies WHERE id = $1`,
      [id.data],
    );
    if (company.rowCount === 0) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono firmy'));
    const websites = await pool.query(
      `SELECT url, domain, method, confirmation, evidence, retrieved_at FROM company_websites
        WHERE company_id = $1 ORDER BY retrieved_at DESC`,
      [id.data],
    );
    const emails = await pool.query(
      `SELECT email, source_page_url, retrieved_at, kind, syntax_ok, mx_status, domain_match, match_level, review_status
         FROM company_emails WHERE company_id = $1 ORDER BY match_level, email`,
      [id.data],
    );
    const history = await pool.query(
      `SELECT field, action, old_value, new_value, source_url, retrieved_at FROM company_contact_history
        WHERE company_id = $1 ORDER BY retrieved_at DESC, id DESC LIMIT 50`,
      [id.data],
    );
    const duplicates = await pool.query(
      `SELECT d.id, d.rule, d.confidence, d.status,
              CASE WHEN d.company_low = $1 THEN d.company_high ELSE d.company_low END AS other_id,
              o.name AS other_name
         FROM duplicate_candidates d
         JOIN companies o ON o.id = CASE WHEN d.company_low = $1 THEN d.company_high ELSE d.company_low END
        WHERE d.company_low = $1 OR d.company_high = $1
        ORDER BY d.created_at`,
      [id.data],
    );
    return {
      company: company.rows[0],
      duplicates: duplicates.rows,
      websites: websites.rows,
      emails: emails.rows,
      contact_history: history.rows,
    };
  });

  app.post<{ Params: { id: string } }>('/api/companies/:id/update', { preHandler: admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = companyUpdateBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane firmy'));
    const current = await pool.query<{ source_code: string; website: string | null }>('SELECT source_code, website FROM companies WHERE id = $1', [id.data]);
    if (current.rowCount === 0) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono firmy'));
    if (isFixtureSource(current.rows[0]?.source_code)) {
      return reply.code(409).send(errorBody('FIXTURE_READ_ONLY', 'Dane testowe są tylko do odczytu'));
    }
    if (websiteRejected(body.data.website, current.rows[0]!.website)) {
      return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowy adres strony WWW'));
    }
    const v = toCompanyUpdateValues(body.data);
    try {
      // Zmiana e-maila zdejmuje weryfikację: nowy adres nie może trafić do kolejki wysyłek bez ponownej decyzji.
      await pool.query(
        `UPDATE companies SET name = $2, name_norm = $3, email = $4, email_raw = $5, domain = $6, website = $7,
                postcode = $8, postcode_outward = $9, city = $10, company_number = $11,
                facebook_url = CASE WHEN $12::boolean THEN $13 ELSE facebook_url END,
                verification_status = CASE WHEN email IS DISTINCT FROM $4 THEN 'needs_review' ELSE verification_status END,
                website_status = CASE WHEN website IS DISTINCT FROM $7 THEN 'unknown' ELSE website_status END,
                updated_at = now()
          WHERE id = $1`,
        [
          id.data, v.name, v.nameNorm, v.email, v.emailRaw, v.domain, v.website,
          v.postcode, v.postcodeOutward, v.city, v.companyNumber,
          v.facebookUrl !== undefined, v.facebookUrl ?? null,
        ],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        return reply.code(409).send(errorBody('DUPLICATE', 'Inna firma ma już ten adres e-mail lub numer'));
      }
      throw error;
    }
    return { id: id.data, updated: true };
  });

  // Company 360: ręczna poprawka wskazanej firmy (tylko company_id, bez dopasowań po nazwie). Nic nie wysyła.
  app.post<{ Params: { id: string } }>('/api/companies/:id/manual-edit', { preHandler: admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = manualEditBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane poprawki'));
    try {
      const saved = await applyManualEdit(pool, id.data, body.data, isFixtureSource);
      return { id: id.data, saved, sent: false };
    } catch (error) {
      if (error instanceof ManualEditError) return reply.code(MANUAL_ERROR_STATUS[error.code]).send(errorBody(error.code, error.message));
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>('/api/companies/:id/manual-verify', { preHandler: admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = manualVerifyBody.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Opisz dowód weryfikacji (10–300 znaków)'));
    try {
      await applyManualVerify(pool, id.data, body.data, isFixtureSource);
      return { id: id.data, verified: body.data.field, sent: false };
    } catch (error) {
      if (error instanceof ManualEditError) return reply.code(MANUAL_ERROR_STATUS[error.code]).send(errorBody(error.code, error.message));
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>('/api/companies/:id/delete', { preHandler: admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = companyDeletion.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // FOR UPDATE wstrzymuje równoległe wysyłki (klucz obcy do companies), więc sprawdzenie blokad jest wiarygodne.
      const found = await client.query<{ name: string; source_code: string; status: string; email: string | null }>(
        'SELECT name, source_code, status, email FROM companies WHERE id = $1 FOR UPDATE',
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
      if (!isDeleteConfirmed(body.data.confirm_name, company.name)) {
        await client.query('ROLLBACK');
        return reply.code(422).send(errorBody('CONFIRM_MISMATCH', 'Wpisana nazwa nie zgadza się z nazwą firmy'));
      }
      const blockers = await findDeletionBlockers(client, id.data);
      if (blockers.length > 0) {
        await client.query('ROLLBACK');
        return reply.code(409).send(
          errorBody('DELETE_BLOCKED', `Firmy nie można usunąć na stałe, bo ma: ${describeBlockers(blockers)}`),
        );
      }
      await client.query('DELETE FROM company_emails WHERE company_id = $1', [id.data]);
      await client.query('DELETE FROM company_websites WHERE company_id = $1', [id.data]);
      await client.query('DELETE FROM companies WHERE id = $1', [id.data]);
      await client.query(
        `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', 'company_deleted', $1, $2)`,
        [
          id.data,
          JSON.stringify({
            name: company.name,
            status: company.status,
            source_code: company.source_code,
            email_domain: company.email?.split('@')[1] ?? null,
          }),
        ],
      );
      await client.query('COMMIT');
      return { id: id.data, deleted: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post<{ Params: { id: string } }>('/api/companies/:id/decision', { preHandler: admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = companyDecision.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    const nextStatus = body.data.action === 'approve' ? 'approved' : 'rejected';
    const source = await pool.query<{ source_code: string }>('SELECT source_code FROM companies WHERE id = $1', [id.data]);
    if (isFixtureSource(source.rows[0]?.source_code)) {
      // Dane testowe są tylko do odczytu: ani zatwierdzenie, ani odrzucenie nie zmienia ich statusu.
      return reply.code(409).send(errorBody('FIXTURE_READ_ONLY', 'Dane testowe są tylko do odczytu'));
    }
    const updated = await pool.query(
      `UPDATE companies SET status = $2, updated_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING id, status`,
      [id.data, nextStatus],
    );
    if (updated.rowCount === 0) {
      const exists = await pool.query('SELECT status FROM companies WHERE id = $1', [id.data]);
      if (exists.rowCount === 0) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono firmy'));
      return reply.code(409).send(errorBody('CONFLICT', 'Firma nie jest w stanie oczekującym'));
    }
    await logActivity(pool, 'admin', `company_${nextStatus}`, id.data, {});
    return updated.rows[0];
  });

  app.get('/api/duplicates', { preHandler: admin }, async (request, reply) => {
    const parsed = duplicateQuery.safeParse(request.query);
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe parametry'));
    const rows = await pool.query(
      `SELECT d.id, d.rule, d.confidence, d.status, d.created_at,
              a.id AS company_a_id, a.name AS company_a_name, a.city AS company_a_city,
              b.id AS company_b_id, b.name AS company_b_name, b.city AS company_b_city
         FROM duplicate_candidates d
         JOIN companies a ON a.id = d.company_low
         JOIN companies b ON b.id = d.company_high
        WHERE d.status = $1
        ORDER BY CASE d.confidence WHEN 'strong' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, d.created_at
        LIMIT 200`,
      [parsed.data.status],
    );
    return { items: rows.rows };
  });

  /** MVP: decyzja zapisuje tylko status. Scalanie nie jest zaimplementowane (ETAP2 §7.6–7.7). */
  app.post<{ Params: { id: string } }>('/api/duplicates/:id/decision', { preHandler: admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = duplicateDecision.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    const updated = await pool.query(
      `UPDATE duplicate_candidates
          SET status = $2, decided_at = now(), decided_by = 'admin'
        WHERE id = $1 AND status = 'open'
        RETURNING id, status`,
      [id.data, body.data.action],
    );
    if (updated.rowCount === 0) {
      return reply.code(409).send(errorBody('CONFLICT', 'Kandydat nie jest otwarty lub nie istnieje'));
    }
    await logActivity(pool, 'admin', `duplicate_${body.data.action}`, id.data, {});
    return updated.rows[0];
  });

  app.post('/api/ingest/companies', { preHandler: ingest }, async (request, reply) => {
    const parsed = ingestBody.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane wejściowe'));
    const { source_code: sourceCode, items } = parsed.data;
    // Firmy z prawdziwych źródeł wchodzą wyłącznie przez poczekalnię discovery (promocja po weryfikacji e-maila).
    // Ten endpoint zapisuje do `companies` bez tej bramki, więc dopuszcza tylko dane syntetyczne.
    if (!isFixtureSource(sourceCode)) {
      return reply.code(422).send(errorBody('SOURCE_NOT_ALLOWED', 'Ten endpoint przyjmuje wyłącznie dane testowe (fixture)'));
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const source = await client.query('SELECT 1 FROM sources WHERE code = $1', [sourceCode]);
      if (source.rowCount === 0) {
        await client.query('ROLLBACK');
        return reply.code(422).send(errorBody('UNKNOWN_SOURCE', 'Nieznane źródło'));
      }

      let created = 0;
      let existing = 0;
      let candidates = 0;
      for (const item of items) {
        const result = await insertCompany(client, {
          sourceCode,
          sourceRef: item.source_ref,
          name: item.name,
          emailRaw: item.email ?? null,
          website: item.website ?? null,
          postcodeRaw: item.postcode ?? null,
          city: item.city ?? null,
          companyNumber: item.company_number ?? null,
          // Nieprawidłowy adres FB nie blokuje partii: pole zostaje puste.
          facebookUrl: normalizeFacebookUrl(item.facebook),
        });
        if (result.inserted) {
          created += 1;
          candidates += result.duplicateCandidatesCreated;
        } else {
          existing += 1;
        }
      }

      const summary = { created, existing, duplicate_candidates_created: candidates, received: items.length };
      await logActivity(client, 'n8n', 'ingest_companies', null, { source_code: sourceCode, ...summary });
      await client.query('COMMIT');
      return summary;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  /**
   * Ręczne dodanie firmy. Najpierw sprawdzenie duplikatów: bez `confirm: true` podobne firmy zwracane są jako 409
   * i nic nie zostaje zapisane. Zapis zawsze jako source `manual`, status „do weryfikacji”, bez wysyłki.
   */
  app.post('/api/companies/manual', { preHandler: admin }, async (request, reply) => {
    const parsed = manualCompanyBody.safeParse(request.body);
    if (!parsed.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane'));
    const body = parsed.data;
    const sourceRef = randomUUID();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const duplicates = await findManualDuplicates(client, body);
      const confirmed = duplicates.filter((item) => item.verdict === 'confirmed');
      if (confirmed.length > 0) {
        // Pewny duplikat: zapis zablokowany także po „Zapisz mimo to”. Powód trafia do dziennika poza wycofaną transakcją.
        await client.query('ROLLBACK');
        await logActivity(pool, 'admin', 'manual_company_duplicate_blocked', confirmed[0]?.id ?? null, {
          name: body.name,
          company_number: body.company_number ?? null,
          matches: confirmed.map((item) => ({ id: item.id, match_reason: item.match_reason, reasons: item.reasons })),
        });
        return reply.code(409).send({
          error: { code: 'DUPLICATE_BLOCKED', message: 'Ta firma już jest w bazie. Zapis zablokowany.' },
          duplicates,
        });
      }
      if (duplicates.length > 0 && !body.confirm) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: { code: 'POSSIBLE_DUPLICATE', message: 'Podobne firmy już istnieją. Sprawdź je i zapisz mimo to, jeśli to inna firma.' },
          duplicates,
        });
      }
      let inserted: Awaited<ReturnType<typeof insertCompany>>;
      try {
        inserted = await insertCompany(client, toCompanyInput(body, sourceRef));
      } catch (error) {
        // Ochrona w bazie (unikalny numer CH w obu tabelach) wygrała wyścig z kontrolą powyżej.
        if ((error as { code?: string }).code !== '23505') throw error;
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: { code: 'DUPLICATE_BLOCKED', message: 'Ta firma już jest w bazie. Zapis zablokowany.' }, duplicates: [] });
      }
      if (!inserted.inserted) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: { code: 'DUPLICATE_BLOCKED', message: 'Ta firma już jest w bazie. Zapis zablokowany.' }, duplicates: [] });
      }
      const row = await client.query<{ id: string }>(
        'SELECT id FROM companies WHERE source_code = $1 AND source_ref = $2',
        [MANUAL_SOURCE_CODE, sourceRef],
      );
      const id = row.rows[0]?.id ?? null;
      await logActivity(client, 'admin', 'manual_company_created', id, {
        possible_duplicates: duplicates.length,
        duplicate_candidates_created: inserted.duplicateCandidatesCreated,
      });
      await client.query('COMMIT');
      return reply.code(201).send({ id, status: 'pending', duplicate_candidates_created: inserted.duplicateCandidatesCreated });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  /**
   * Import firm z pliku CSV. `preview` tylko czyta i klasyfikuje wiersze; zapis w jednej transakcji, bez wysyłki.
   */
  const csvBody = z.object({
    csv: z.string().min(1).max(CSV_MAX_BYTES + 1024),
    include_possible: z.boolean().default(false),
    mapping: z.record(z.string(), z.number().int().min(0).nullable()).optional(),
  });
  for (const commit of [false, true]) {
    app.post(commit ? "/api/import/companies" : "/api/import/companies/preview", { preHandler: admin, bodyLimit: 3 * 1024 * 1024 }, async (request, reply) => {
      const body = csvBody.safeParse(request.body);
      if (!body.success) return reply.code(422).send(errorBody("VALIDATION", "Brak pliku CSV albo plik za duży (limit 2 MB)."));
      const mapping = body.data.mapping ? sanitizeMapping(body.data.mapping) : undefined;
      const parsed = parseCompaniesCsv(body.data.csv, mapping);
      if (parsed.error) return reply.code(422).send(errorBody("CSV_INVALID", parsed.error));
      const meta = { headers: parsed.headers, mapping: parsed.mapping, unknown_headers: parsed.unknownHeaders };
      if (parsed.needsMapping) {
        if (commit) return reply.code(422).send(errorBody("CSV_MAPPING", "Wskaż kolumnę z nazwą firmy."));
        return reply.send({ ...meta, needs_mapping: true, rows: [], counts: emptyCounts(), saved: 0, facebook_filled: 0, committed: false });
      }
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const summary = await runCsvImport(client, parsed, { commit, includePossible: body.data.include_possible });
        if (commit) {
          await logActivity(client, "admin", "csv_import", null, { rows: parsed.rows.length, saved: summary.saved, counts: summary.counts, facebook_filled: summary.facebook_filled });
          await client.query("COMMIT");
        } else {
          await client.query("ROLLBACK");
        }
        return reply.send({ ...meta, ...summary, needs_mapping: false, committed: commit });
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
  }

  registerEmailReviewRoutes(app, pool, { admin });
  registerDiscoveryRoutes(app, pool, config, { admin, ingest });
  registerOutreachRoutes(app, pool);
  const sendService = new OutreachSendService({
    pool,
    env: process.env,
    settings: loadMessageSettings(process.env),
    logoPath: config.panelHtmlPath ? join(dirname(config.panelHtmlPath), 'email-logo.png') : null,
    backgroundPath: config.panelHtmlPath ? join(dirname(config.panelHtmlPath), 'email-background.jpg') : null,
    log: app.log,
  });
  registerOutreachMessageRoutes(app, pool, process.env, { admin, ingest }, sendService);
  registerAutomationRoutes(app, { pool, env: process.env, service: sendService, guards: { admin, ingest } });
  // AUTO MODE: krok wysyłki wywołuje n8n (AUTO_SEND_SCHEDULER=n8n, POST /api/outreach/auto/tick)
  // albo wewnętrzny zegar API. Oba sprawdzają w bazie, czy AUTO MODE jest włączony (domyślnie wyłączony).
  if (process.env.AUTO_SEND_SCHEDULER !== 'n8n') {
    sendService.startAutoScheduler();
    app.addHook('onClose', async () => sendService.stopAutoScheduler());
  }
  registerEnrichmentRoutes(app, pool, config, { admin, ingest });
  registerControlRoutes(app, pool, sendService, { admin });
  // Growth v2: tylko odczyt, tylko admin; bez flagi trasy nie istnieją.
  if (growthRoutesEnabled(config)) registerGrowthRoutes(app, pool, { admin });
  // Claim: osobna flaga CLAIMS_ENABLED i wymagana tabela business_claims (migracja 021). Bez nadawcy kodów (wysyłka BLOCKED).
  // Rejestracja w pluginie: sprawdzenie tabeli jest asynchroniczne, a Fastify czeka na pluginy przed listen().
  if (claimRoutesEnabled(process.env)) {
    app.register(async (instance) => {
      if (await claimsTableExists(pool)) {
        registerClaimRoutes(instance, pool, { admin }, { allowedOrigin: process.env.CLAIMS_ALLOWED_ORIGIN?.trim() || null, sender: null });
      } else {
        instance.log.warn('CLAIMS_ENABLED=true, ale brak tabeli business_claims (migracja 021) – trasy Claim nie zostały zarejestrowane');
      }
    });
  }
  // Discovery v2 + kolejka leadów: osobna flaga DISCOVERY_V2_ENABLED i tabele migracji 022 (domyślnie OFF).
  if (discoveryRoutesEnabled(process.env)) {
    app.register(async (instance) => registerDiscoveryIfEnabled(instance, pool, config, { admin }));
  }
}
