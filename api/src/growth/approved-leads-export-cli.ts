import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { loadApprovedLeadsExport } from './approved-leads-export.js';

/**
 * Eksport zaakceptowanych leadów do pliku `local-import` Tidyrow. LINKARO tylko odczyt (READ ONLY); zapisuje wyłącznie plik.
 *   GROWTH_DATABASE_URL=… node dist/growth/approved-leads-export-cli.js [--out plik.json]
 * Dalej (Tidyrow, osobna zgoda): `node dist/cli.js local-import plik.json` (próba) → `--apply` → `run` → `price`.
 */
async function main(): Promise<void> {
  const url = process.env.GROWTH_DATABASE_URL;
  if (!url) throw new Error('Wymagane GROWTH_DATABASE_URL');
  const outIndex = process.argv.indexOf('--out');
  const out = outIndex > 0 ? process.argv[outIndex + 1] : undefined;
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const result = await loadApprovedLeadsExport(pool);
    if (out && result.file) writeFileSync(out, `${JSON.stringify(result.file, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({
      mode: 'READ ONLY',
      toAudit: result.audit.length,
      websiteBuild: result.websiteBuild.length,
      skipped: result.skipped.length,
      file: out && result.file ? out : null,
      audit: result.audit,
      websiteBuildLeads: result.websiteBuild,
      skippedLeads: result.skipped,
      outreach: 'not_started',
    }, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
