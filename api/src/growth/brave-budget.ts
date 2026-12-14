import type pg from 'pg';
import type { Config } from '../config.js';
import { BRAVE_DEFAULT_MONTHLY_LIMIT, BraveSearchProvider } from '../enrichment/brave-search.js';
import { PgSearchUsageLedger } from './search-usage-ledger.js';

export const BRAVE_DEFAULT_DAILY_LIMIT = 40;

/**
 * Jedyne miejsce tworzenia adaptera Brave: Discovery v2, wzbogacanie i recovery dzielą trwały licznik `search_usage`,
 * limit miesięczny, globalny limit dzienny i wyłącznik BRAVE_ENABLED. Brak klucza albo wyłącznik = brak wyszukiwarki.
 * Licznik w bazie działa zawsze (niezależnie od GROWTH_V2_ENABLED), więc restart API nie zeruje zużycia.
 */
export function createBraveProvider(config: Pick<Config, 'braveSearchApiKey' | 'brave'>, pool: pg.Pool): BraveSearchProvider | null {
  const budget = config.brave ?? { enabled: true, monthlyLimit: BRAVE_DEFAULT_MONTHLY_LIMIT, dailyLimit: BRAVE_DEFAULT_DAILY_LIMIT };
  if (!config.braveSearchApiKey || !budget.enabled || budget.monthlyLimit === 0 || budget.dailyLimit === 0) return null;
  return new BraveSearchProvider({
    apiKey: config.braveSearchApiKey,
    monthlyLimit: budget.monthlyLimit,
    ledger: new PgSearchUsageLedger(pool, { dailyLimit: budget.dailyLimit }),
  });
}
