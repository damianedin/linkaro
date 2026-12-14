import pg from 'pg';
import { buildIdentityReport } from './identity.js';
import { assertTestDatabase, loadLinkaroRecords, loadTidyrowFirms } from './identity-sources.js';
import { syncIdentityRegistry } from './identity-store.js';

/**
 * Synchronizacja rejestru tożsamości (tabele 020) z LINKARO i Tidyrow.
 *   GROWTH_DATABASE_URL=… TIDYROW_SQLITE=… node dist/growth/identity-sync-cli.js [--apply]
 * Domyślnie dry-run: wszystkie zapisy w transakcji, która jest WYCOFYWANA (sprawdza ograniczenia bazy, nic nie zostaje).
 * Oba tryby tylko na bazie mala_test* (dla produkcji: identity-dryrun-cli, READ ONLY). Tidyrow zawsze tylko do odczytu. Brak scaleń – konflikty jako propozycje.
 */
async function main(): Promise<void> {
  const url = process.env.GROWTH_DATABASE_URL;
  const sqlitePath = process.env.TIDYROW_SQLITE;
  if (!url || !sqlitePath) throw new Error('Wymagane GROWTH_DATABASE_URL i TIDYROW_SQLITE');
  const apply = process.argv.includes('--apply');
  // Także dry-run pisze (w wycofywanej transakcji) – produkcja dozwolona wyłącznie przez identity-dryrun-cli (READ ONLY).
  assertTestDatabase(url);

  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const { companies, candidates } = await loadLinkaroRecords(pool);
    const report = buildIdentityReport({ companies, candidates, tidyrowFirms: loadTidyrowFirms(sqlitePath) });
    const summary = await syncIdentityRegistry(pool, report, { apply });
    process.stdout.write(`${JSON.stringify({ mode: apply ? 'apply' : 'dry-run (rollback)', ...summary }, null, 2)}\n`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
