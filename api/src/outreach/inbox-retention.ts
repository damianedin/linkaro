import type pg from 'pg';

/**
 * Retencja treści Skrzynki: po 12 miesiącach od received_at czyścimy tylko treść maila (body_clean i snippet).
 * Fakty operacyjne zostają: wiersz, rodzaj, firma, intencja, suppression, wypis, skarga, zwrot, internal_test,
 * tożsamość do rediscovery protection i historia kontaktu. Nic nie zmienia NIE KONTAKTOWAĆ.
 * Operacja jest idempotentna: powtórne uruchomienie nie zmienia już wyczyszczonych wierszy.
 */
export const CONTENT_RETENTION_INTERVAL = '12 months';

/** Zwraca wyłącznie liczbę wyczyszczonych wierszy. Nie zwraca ani nie loguje treści. */
export async function cleanupExpiredInboxContent(pool: pg.Pool, now: Date = new Date()): Promise<number> {
  const result = await pool.query(
    `UPDATE inbox_messages
        SET body_clean = NULL, snippet = NULL
      WHERE received_at < $1::timestamptz - interval '${CONTENT_RETENTION_INTERVAL}'
        AND (body_clean IS NOT NULL OR snippet IS NOT NULL)`,
    [now],
  );
  return result.rowCount ?? 0;
}
