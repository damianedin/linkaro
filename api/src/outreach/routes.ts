import type { FastifyInstance, FastifyReply } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { suppressContact } from './suppression.js';

const token = z.string().uuid();

/** Strona potwierdzenia. Ta sama treść dla każdego wejścia: nie ujawnia, czy adres był w bazie. */
const CONFIRMATION_PAGE = `<!DOCTYPE html>
<html lang="pl">
<head><meta charset="utf-8"><meta name="robots" content="noindex"><title>LINKARO – rezygnacja</title></head>
<body>
<h1>Rezygnacja z wiadomości LINKARO</h1>
<p>Jeśli Twój adres był w naszej bazie, został usunięty z przyszłych wiadomości LINKARO.</p>
<hr>
<h1>Unsubscribe from LINKARO messages</h1>
<p>If your address was in our records, it has been removed from future LINKARO messages.</p>
</body>
</html>`;

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'",
  'X-Robots-Tag': 'noindex',
};

/**
 * Wypis z kontaktów (publiczny, bez logowania). Token jest losowym UUID przypisanym firmie.
 * Wypis dodaje adres do listy wykluczeń i ustawia blokadę kontaktu. Nie usuwa firmy.
 */
export function registerOutreachRoutes(app: FastifyInstance, pool: pg.Pool): void {
  const unsubscribe = async (tokenParam: string, reply: FastifyReply) => {
    const parsed = token.safeParse(tokenParam);
    if (parsed.success) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query<{ id: string; email: string | null }>(
          'SELECT id, email FROM companies WHERE unsubscribe_token = $1 FOR UPDATE',
          [parsed.data],
        );
        const company = found.rows[0];
        if (company) {
          await suppressContact(client, { email: company.email, companyId: company.id, reason: 'unsubscribed' });
          await client.query(
            `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('public', 'contact_unsubscribed', $1, '{}')`,
            [company.id],
          );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
    return reply.code(200).headers(PAGE_HEADERS).send(CONFIRMATION_PAGE);
  };

  app.get<{ Params: { token: string } }>('/unsubscribe/:token', async (request, reply) =>
    unsubscribe(request.params.token, reply),
  );
  app.post<{ Params: { token: string } }>('/unsubscribe/:token', async (request, reply) =>
    unsubscribe(request.params.token, reply),
  );
}
