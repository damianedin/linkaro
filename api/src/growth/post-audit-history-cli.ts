import { readFileSync } from 'node:fs';
import pg from 'pg';
import { recordPostAuditHistory } from './post-audit-history.js';

/**
 * Historia Lead Intelligence (plik z `tidyrow post-audit-export --out`). Domyślnie DRY-RUN (BEGIN READ ONLY).
 *   GROWTH_DATABASE_URL=… node dist/growth/post-audit-history-cli.js plik.json --by Oskar [--apply] [--production-approved]
 *  --apply                 zapis (tylko INSERT do lead_assessment_history) – tylko baza mala_test*.
 *  --production-approved   zapis na produkcji – WYŁĄCZNIE po zgodzie właściciela i po migracji 024.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const url = process.env.GROWTH_DATABASE_URL;
  if (!url) throw new Error('Wymagane GROWTH_DATABASE_URL');
  const path = args.find((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--by');
  const by = args.includes('--by') ? args[args.indexOf('--by') + 1] : undefined;
  if (!path || !by) throw new Error('Podaj plik i --by <osoba>');
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const result = await recordPostAuditHistory(pool, JSON.parse(readFileSync(path, 'utf8')) as unknown, {
      apply: args.includes('--apply'),
      databaseName: new URL(url).pathname.replace(/^\//, ''),
      productionApproved: args.includes('--production-approved'),
      recordedBy: by,
    });
    console.log(JSON.stringify({ mode: result.applied ? 'APPLIED (append-only history)' : 'DRY-RUN (READ ONLY)', migration_024: result.migration_024, counts: result.counts, rows: result.rows }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
