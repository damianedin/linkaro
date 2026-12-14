import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { insertCompany } from '../companies.js';

interface ReviewRow {
  id: string;
  candidate_id: string;
  email: string;
  source_url: string;
  status: string;
  name: string;
  city: string | null;
  company_number: string | null;
  postcode: string | null;
  source_code: string;
  source_ref: string;
  retrieved_at: Date;
  sic_codes: string[] | null;
}

const decisionBody = z.object({ note: z.string().trim().max(500).optional() }).default({});

/**
 * Przegląd e-maili znalezionych bez potwierdzonej strony. Zatwierdzenie przenosi firmę do companies (wyzwalacz
 * z migracji 014 zatwierdza ją, bo człowiek właśnie to zrobił). Odrzucenie tylko zmienia status; nic nie jest usuwane.
 */
export function registerEmailReviewRoutes(app: FastifyInstance, pool: pg.Pool, guards: { admin: preHandlerHookHandler }): void {
  app.get('/api/email-review', { preHandler: guards.admin }, async () => {
    const result = await pool.query<ReviewRow>(
      `SELECT r.id, r.candidate_id, r.email, r.source_url, r.status,
              c.name, c.city, c.company_number, c.postcode, c.source_code, c.source_ref, c.retrieved_at, c.sic_codes
         FROM email_review r
         JOIN discovery_candidates c ON c.id = r.candidate_id
        WHERE r.status = 'pending'
        ORDER BY r.created_at
        LIMIT 200`,
    );
    return { items: result.rows };
  });

  app.post<{ Params: { id: string } }>('/api/email-review/:id/approve', { preHandler: guards.admin }, async (request, reply) => {
    const body = decisionBody.safeParse(request.body ?? {});
    if (!body.success) return reply.code(422).send({ error: { code: 'VALIDATION', message: 'Nieprawidłowe dane' } });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<ReviewRow>(
        `SELECT r.id, r.candidate_id, r.email, r.source_url, r.status,
                c.name, c.city, c.company_number, c.postcode, c.source_code, c.source_ref, c.retrieved_at, c.sic_codes
           FROM email_review r JOIN discovery_candidates c ON c.id = r.candidate_id
          WHERE r.id = $1 FOR UPDATE OF r`,
        [request.params.id],
      );
      const row = found.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Brak pozycji do przeglądu.' } });
      }
      if (row.status !== 'pending') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: { code: 'ALREADY_DECIDED', message: 'Ta pozycja została już rozstrzygnięta.' } });
      }
      const inserted = await insertCompany(client, {
        sourceCode: row.source_code,
        sourceRef: row.source_ref,
        name: row.name,
        emailRaw: row.email,
        companyNumber: row.company_number,
        city: row.city,
        postcodeRaw: row.postcode,
        sourceUrl: row.source_url,
        sourceRetrievedAt: row.retrieved_at,
        sicCodes: row.sic_codes,
        verificationStatus: null,
      });
      if (!inserted.inserted) {
        await client.query('ROLLBACK');
        return reply.code(409).send({
          error: { code: 'NOT_INSERTED', message: `Nie zapisano firmy (${inserted.skipped ?? 'duplikat'}). Sprawdź istniejące wpisy.` },
        });
      }
      const company = await client.query<{ id: string }>('SELECT id FROM companies WHERE source_code = $1 AND source_ref = $2', [row.source_code, row.source_ref]);
      const companyId = company.rows[0]?.id ?? null;
      await client.query(`UPDATE email_review SET status = 'approved', decided_at = now(), decided_by = 'admin' WHERE id = $1`, [row.id]);
      await client.query(`UPDATE discovery_candidates SET status = 'promoted', promoted_company_id = $2, updated_at = now() WHERE id = $1`, [row.candidate_id, companyId]);
      await client.query(
        'INSERT INTO activity_log (actor, action, entity_id, details) VALUES ($1, $2, $3, $4)',
        ['admin', 'email_review_approved', companyId, JSON.stringify({ email: row.email, source_url: row.source_url, note: body.data.note ?? null })],
      );
      await client.query('COMMIT');
      return reply.send({ id: companyId, status: 'approved' });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post<{ Params: { id: string } }>('/api/email-review/:id/reject', { preHandler: guards.admin }, async (request, reply) => {
    const body = decisionBody.safeParse(request.body ?? {});
    if (!body.success) return reply.code(422).send({ error: { code: 'VALIDATION', message: 'Nieprawidłowe dane' } });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<{ candidate_id: string; status: string; email: string }>(
        `SELECT candidate_id, status, email FROM email_review WHERE id = $1 FOR UPDATE`,
        [request.params.id],
      );
      const row = found.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Brak pozycji do przeglądu.' } });
      }
      if (row.status !== 'pending') {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: { code: 'ALREADY_DECIDED', message: 'Ta pozycja została już rozstrzygnięta.' } });
      }
      await client.query(`UPDATE email_review SET status = 'rejected', decided_at = now(), decided_by = 'admin' WHERE id = $1`, [request.params.id]);
      await client.query(
        `UPDATE discovery_candidates SET status = 'no_email', last_error = 'Odrzucono e-mail z przeglądu', updated_at = now() WHERE id = $1`,
        [row.candidate_id],
      );
      await client.query(
        'INSERT INTO activity_log (actor, action, entity_id, details) VALUES ($1, $2, $3, $4)',
        ['admin', 'email_review_rejected', null, JSON.stringify({ email: row.email, note: body.data.note ?? null })],
      );
      await client.query('COMMIT');
      return reply.send({ id: request.params.id, status: 'rejected' });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
}
