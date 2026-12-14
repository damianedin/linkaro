import { writeFile } from 'node:fs/promises';
import pg from 'pg';
import { PoliteFetcher } from '../enrichment/fetcher.js';
import { reevaluateCandidates } from './reevaluate.js';
import { buildRecoveryList, countRecoveryClasses, recoveryCsv } from './recovery.js';

/**
 * Użycie (domyślnie DRY-RUN, offline, bez Brave):
 *   GROWTH_DATABASE_URL=postgres://... node dist-test/growth/reevaluate-cli.js [--limit 500] [--status no_email,unconfirmed_site] [--fetch] [--apply] [--json]
 *  --fetch  pobiera strony znanych adresów i wariantów domen (DNS, robots.txt). Nigdy nie wywołuje Brave.
 *  --apply  zapisuje findingi i wynik filtra – TYLKO na bazie mala_test*. Statusy kandydatów nie są zmieniane.
 *  --recovery plik.csv|plik.json  lista firm możliwych do odzyskania (akcja, priorytet, dowody) – tylko propozycje.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const url = process.env.GROWTH_DATABASE_URL;
  if (!url) throw new Error('Brak GROWTH_DATABASE_URL');
  const databaseName = new URL(url).pathname.replace(/^\//, '');
  const limitIndex = args.indexOf('--limit');
  const limit = limitIndex >= 0 ? Math.min(Math.max(Number(args[limitIndex + 1]) || 500, 1), 2000) : 500;
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const summary = await reevaluateCandidates(pool, {
      limit,
      databaseName,
      apply: args.includes('--apply'),
      fetcher: args.includes('--fetch') ? new PoliteFetcher() : null,
      statuses: args.includes('--status') ? (args[args.indexOf('--status') + 1] ?? '').split(',') : undefined,
    });
    const recoveryIndex = args.indexOf('--recovery');
    if (recoveryIndex >= 0) {
      // Lista odzyskiwania (P2): CSV albo JSON wg rozszerzenia; tylko propozycje, bez zmian w bazie.
      const target = args[recoveryIndex + 1];
      if (!target) throw new Error('--recovery wymaga ścieżki pliku (.csv albo .json)');
      const items = buildRecoveryList(summary.rows);
      await writeFile(target, target.endsWith('.json') ? `${JSON.stringify(items, null, 2)}\n` : recoveryCsv(items), 'utf8');
      process.stderr.write(`lista odzyskiwania: ${items.length} pozycji → ${target}\n`);
    }
    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      return;
    }
    const { rows, ...totals } = summary;
    const byRecoveryClass = countRecoveryClasses(buildRecoveryList(rows, { includeNone: true }));
    process.stdout.write(`baza: ${databaseName}\n${JSON.stringify({ ...totals, byRecoveryClass }, null, 2)}\n`);
    for (const row of rows.filter((r) => r.proposal !== 'needs_paid_search' && r.proposal !== 'no_change').slice(0, 60)) {
      process.stdout.write(`${row.status.padEnd(16)} ${row.proposal.padEnd(22)} ${row.prefilter.padEnd(12)} ${row.name} :: ${row.reason}\n`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
