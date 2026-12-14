import { createRequire } from 'node:module';
import type pg from 'pg';
import type { CandidateRecord, CompanyRecord, TidyrowFirmRecord } from './identity.js';

/** Odczyt danych do rejestru tożsamości: LINKARO w transakcji READ ONLY, Tidyrow w trybie readOnly (node:sqlite). */

interface SqliteDb {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  close(): void;
}

export async function loadLinkaroRecords(pool: pg.Pool): Promise<{ companies: CompanyRecord[]; candidates: CandidateRecord[] }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const companies = (await client.query<CompanyRecord>('SELECT id, name, company_number, domain FROM companies')).rows;
    const candidates = (await client.query<CandidateRecord>('SELECT id, name, company_number, promoted_company_id, status FROM discovery_candidates')).rows;
    await client.query('ROLLBACK');
    return { companies, candidates };
  } finally {
    client.release();
  }
}

export function openSqliteReadOnly(path: string): SqliteDb {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteDb };
  return new DatabaseSync(path, { readOnly: true });
}

export function loadTidyrowFirms(sqlitePath: string): TidyrowFirmRecord[] {
  const db = openSqliteReadOnly(sqlitePath);
  try {
    return db.prepare('SELECT firm_id, company_name, website, origin FROM firms').all() as TidyrowFirmRecord[];
  } finally {
    db.close();
  }
}

/** Zapis do bazy dozwolony tylko na izolowanej kopii (mala_test*). */
export function assertTestDatabase(url: string): void {
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!/^mala_test[a-z0-9_]*$/.test(name)) throw new Error(`Zapis dozwolony tylko na bazie testowej mala_test*, nie na ${name}`);
}
