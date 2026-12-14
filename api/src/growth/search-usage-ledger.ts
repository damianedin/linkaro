import { createHash } from 'node:crypto';
import type pg from 'pg';

/**
 * Growth v2: trwały licznik zapytań do płatnych wyszukiwarek (tabela `search_usage`, migracja 019).
 *
 * Zasady:
 *  - rezerwacja PRZED żądaniem HTTP, w jednej transakcji z blokadą doradczą na (dostawca, miesiąc) i sprawdzeniem limitu,
 *    więc restart API ani dwa równoległe procesy nie przekroczą limitu miesięcznego;
 *  - fail closed: błąd bazy (np. brak tabeli, gdy migracja nie jest zastosowana) = brak zapytania;
 *  - nigdy nie zapisujemy klucza API, nagłówków, treści zapytania ani odpowiedzi; zapytanie tylko jako skrót sha256.
 */

export type SearchProviderCode = 'brave' | 'tavily';
export type SearchQueryKind = 'site_search' | 'email_fallback' | 'other';
export type SearchOutcome = 'ok' | 'http_error' | 'network_error' | 'halted';

export interface SearchUsageContext {
  /** Id kandydata LUB firmy (ścieżka wzbogacania używa obu); zapis przypisuje je do tabeli, w której istnieje. */
  subjectId?: string | null;
  kind?: SearchQueryKind;
}

export interface SearchReservation {
  id: string;
  usedAfter: number;
}

export interface MonthlyUsage {
  month: string;
  units: number;
  ok: number;
  errors: number;
  unfinished: number;
}

export interface SearchUsageLedger {
  /** Zużycie w miesiącu (wszystkie rezerwacje, także nieudane – dostawca może je rozliczyć). */
  monthUsed(provider: SearchProviderCode, month: string): Promise<number>;
  /** Rezerwuje jednostkę; zwraca null, gdy limit miesięczny zostałby przekroczony. */
  reserve(provider: SearchProviderCode, month: string, limit: number, query: string, context: SearchUsageContext): Promise<SearchReservation | null>;
  finish(id: string, outcome: SearchOutcome, httpStatus: number | null): Promise<void>;
}

export function usageMonth(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function hashQuery(query: string): string {
  return createHash('sha256').update(query.trim().toLowerCase()).digest('hex');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrNull = (value: string | null | undefined) => (value && UUID.test(value) ? value : null);

/**
 * Wspólne warunki STOP dla WSZYSTKICH zapytań Brave (Discovery v2, wzbogacanie, recovery): jeden trwały licznik,
 * limit miesięczny (przekazywany przez adapter) i globalny limit dzienny (wszystkie ścieżki razem, dzień UTC).
 */
export interface LedgerLimits {
  dailyLimit?: number;
}

export class PgSearchUsageLedger implements SearchUsageLedger {
  constructor(private readonly pool: pg.Pool, private readonly limits: LedgerLimits = {}) {}

  async monthUsed(provider: SearchProviderCode, month: string): Promise<number> {
    const result = await this.pool.query<{ used: string }>(
      'SELECT coalesce(sum(units), 0)::text AS used FROM search_usage WHERE provider = $1 AND usage_month = $2',
      [provider, month],
    );
    return Number(result.rows[0]?.used ?? 0);
  }

  async reserve(provider: SearchProviderCode, month: string, limit: number, query: string, context: SearchUsageContext): Promise<SearchReservation | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`search_usage:${provider}:${month}`]);
      const used = Number(
        (await client.query<{ used: string }>(
          'SELECT coalesce(sum(units), 0)::text AS used FROM search_usage WHERE provider = $1 AND usage_month = $2',
          [provider, month],
        )).rows[0]?.used ?? 0,
      );
      if (used + 1 > limit) {
        await client.query('ROLLBACK');
        return null;
      }
      if (this.limits.dailyLimit !== undefined) {
        const today = Number((await client.query<{ used: string }>(
          `SELECT coalesce(sum(units), 0)::text AS used FROM search_usage WHERE provider = $1 AND occurred_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
          [provider],
        )).rows[0]?.used ?? 0);
        if (today + 1 > this.limits.dailyLimit) {
          await client.query('ROLLBACK');
          return null;
        }
      }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO search_usage (provider, usage_month, candidate_id, company_id, query_kind, query_hash, units, outcome)
         VALUES ($1, $2,
                 (SELECT id FROM discovery_candidates WHERE id = $3::uuid),
                 (SELECT id FROM companies WHERE id = $3::uuid),
                 $4, $5, 1, 'reserved') RETURNING id::text AS id`,
        [provider, month, uuidOrNull(context.subjectId), context.kind ?? 'other', hashQuery(query)],
      );
      await client.query('COMMIT');
      return { id: inserted.rows[0]!.id, usedAfter: used + 1 };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async finish(id: string, outcome: SearchOutcome, httpStatus: number | null): Promise<void> {
    await this.pool.query('UPDATE search_usage SET outcome = $2, http_status = $3, finished_at = now() WHERE id = $1', [id, outcome, httpStatus]);
  }

  async monthly(provider: SearchProviderCode): Promise<MonthlyUsage[]> {
    const result = await this.pool.query<{ usage_month: string; units: string; ok: string; errors: string; unfinished: string }>(
      `SELECT usage_month, units::text, ok::text, errors::text, unfinished::text FROM search_usage_monthly WHERE provider = $1 ORDER BY usage_month DESC`,
      [provider],
    );
    return result.rows.map((row) => ({ month: row.usage_month, units: Number(row.units), ok: Number(row.ok), errors: Number(row.errors), unfinished: Number(row.unfinished) }));
  }
}

/** Implementacja w pamięci (testy). `failWith` symuluje niedostępną tabelę. */
export class InMemorySearchUsageLedger implements SearchUsageLedger {
  readonly rows: Array<{ id: string; provider: SearchProviderCode; month: string; context: SearchUsageContext; queryHash: string; outcome: string; httpStatus: number | null }> = [];
  failWith: Error | null = null;
  constructor(private readonly limits: LedgerLimits = {}) {}

  async monthUsed(provider: SearchProviderCode, month: string): Promise<number> {
    if (this.failWith) throw this.failWith;
    return this.rows.filter((row) => row.provider === provider && row.month === month).length;
  }

  async reserve(provider: SearchProviderCode, month: string, limit: number, query: string, context: SearchUsageContext): Promise<SearchReservation | null> {
    if (this.failWith) throw this.failWith;
    const used = await this.monthUsed(provider, month);
    if (used + 1 > limit) return null;
    // W pamięci (testy) wszystkie wpisy traktujemy jako dzisiejsze.
    if (this.limits.dailyLimit !== undefined && this.rows.filter((row) => row.provider === provider).length + 1 > this.limits.dailyLimit) return null;
    const id = String(this.rows.length + 1);
    this.rows.push({ id, provider, month, context, queryHash: hashQuery(query), outcome: 'reserved', httpStatus: null });
    return { id, usedAfter: used + 1 };
  }

  async finish(id: string, outcome: SearchOutcome, httpStatus: number | null): Promise<void> {
    if (this.failWith) throw this.failWith;
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row) Object.assign(row, { outcome, httpStatus });
  }
}
