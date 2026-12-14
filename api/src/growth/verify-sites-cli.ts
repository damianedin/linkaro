import pg from 'pg';
import { PoliteFetcher } from '../enrichment/fetcher.js';
import { verifyCompanySites } from './verify-sites.js';

/**
 * Trwała weryfikacja stron firm (bez Brave, bez zgadywania domen, bez zmian firm). Domyślnie DRY-RUN (pobiera strony, nic nie zapisuje).
 *   GROWTH_DATABASE_URL=… node dist/growth/verify-sites-cli.js [--limit 50] [--recheck-days 30] [--apply] [--production-approved]
 *  --apply                 zapis dowodów w candidate_site_findings – tylko baza mala_test*.
 *  --production-approved   zapis na produkcji – WYŁĄCZNIE po zgodzie właściciela.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const url = process.env.GROWTH_DATABASE_URL;
  if (!url) throw new Error('Wymagane GROWTH_DATABASE_URL');
  const valueOf = (flag: string) => (args.includes(flag) ? Number(args[args.indexOf(flag) + 1]) : undefined);
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const result = await verifyCompanySites(pool, {
      fetcher: new PoliteFetcher(),
      databaseName: new URL(url).pathname.replace(/^\//, ''),
      apply: args.includes('--apply'),
      productionApproved: args.includes('--production-approved'),
      limit: valueOf('--limit') || 50,
      recheckDays: valueOf('--recheck-days'),
    });
    console.log(JSON.stringify({ mode: result.applied ? 'APPLIED (findings only)' : 'DRY-RUN', brave_queries: 0, counts: result.counts, rows: result.rows }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
