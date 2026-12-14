import { readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import { importAuditLeads } from './audit-leads-import.js';

/**
 * Lead Intelligence dla audytowanych firm (plik z `tidyrow audit-leads --out`). Domyślnie DRY-RUN (BEGIN READ ONLY).
 *   GROWTH_DATABASE_URL=… node dist/growth/audit-leads-import-cli.js plik.json [--apply] [--include-unqualified]
 *  --apply                  zapis nowych ocen 'pending' – tylko baza mala_test*.
 *  --out plik.json         oceny (wszystkie, także niezakwalifikowane) do podglądu w Company 360 – tylko plik.
 *  --production-approved    zapis na produkcji – WYŁĄCZNIE po zgodzie właściciela (osobna decyzja). Tylko INSERT, bez zmian istniejących ocen.
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const url = process.env.GROWTH_DATABASE_URL;
  if (!url) throw new Error('Wymagane GROWTH_DATABASE_URL');
  const path = args.find((arg, index) => !arg.startsWith('--') && args[index - 1] !== '--out');
  if (!path) throw new Error('Podaj plik z `tidyrow audit-leads --out`');
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const result = await importAuditLeads(pool, JSON.parse(readFileSync(path, 'utf8')) as unknown, {
      apply: args.includes('--apply'),
      databaseName: new URL(url).pathname.replace(/^\//, ''),
      productionApproved: args.includes('--production-approved'),
      includeUnqualified: args.includes('--include-unqualified'),
    });
    const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : undefined;
    if (out) {
      writeFileSync(out, `${JSON.stringify({
        version: 1,
        kind: 'linkaro_audit_lead_assessments',
        generated_at: new Date().toISOString(),
        stored: result.applied,
        items: result.rows.map((row) => ({ identity_key: row.identity_key, firm_id: row.audit.firm_id, audit_id: row.audit.audit_id, action: row.action, ...row.lead })),
      }, null, 2)}\n`, 'utf8');
    }
    console.log(JSON.stringify({
      mode: result.applied ? 'APPLIED (pending HUMAN_APPROVAL)' : 'DRY-RUN (READ ONLY)',
      counts: result.counts,
      rows: result.rows.map((row) => ({ key: row.identity_key, name: row.display_name, audit: `${row.audit.score ?? '–'} ${row.audit.grade ?? ''}`.trim(), score: row.lead.tidyrow_lead_score, reasons: row.lead.lead_reasons, package: row.lead.recommended_package, price_from: row.lead.estimated_price_from, action: row.action })),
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
