import type pg from 'pg';
import type { FetchResult, PageFetcher } from './fetcher.js';

export interface RecordedQuery {
  sql: string;
  params: unknown[];
}

/** Fałszywy klient pg: zwraca firmę z kolejki i rejestruje wszystkie zapytania. Bez połączenia z bazą. */
export function fakeEnrichmentPool(company: Record<string, unknown>): { pool: pg.Pool; calls: RecordedQuery[] } {
  const calls: RecordedQuery[] = [];
  const handle = async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('UPDATE companies') && sql.includes('SKIP LOCKED')) return { rows: [company], rowCount: 1 };
    if (sql.includes('count(*)')) return { rows: [{ n: 0 }], rowCount: 1 };
    if (sql.includes('FOR UPDATE')) return { rows: [{ website: null, domain: null, email: null }], rowCount: 1 };
    if (sql.includes('INSERT INTO company_emails')) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  const client = { query: handle, release: () => undefined };
  return { pool: { query: handle, connect: async () => client } as unknown as pg.Pool, calls };
}

/** Pobieranie z mapy adres → HTML. Nieznane adresy zwracają błąd; żądania są zapamiętywane. */
export function fetcherFor(pages: Record<string, string>): { fetcher: PageFetcher; requested: string[] } {
  const requested: string[] = [];
  const fetcher: PageFetcher = {
    async fetchHtml(url: URL): Promise<FetchResult> {
      requested.push(url.href);
      const html = pages[url.href];
      return html === undefined ? { ok: false, reason: 'status' } : { ok: true, url, html };
    },
  };
  return { fetcher, requested };
}
