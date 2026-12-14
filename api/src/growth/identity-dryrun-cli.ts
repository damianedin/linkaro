import pg from 'pg';
import { buildIdentityReport } from './identity.js';
import { loadLinkaroRecords, loadTidyrowFirms } from './identity-sources.js';

/**
 * Dry-run rejestru tożsamości: TYLKO ODCZYT z LINKARO (GROWTH_DATABASE_URL) i z Tidyrow (TIDYROW_SQLITE, tryb readOnly).
 * Nic nie zapisuje, nie scala i nie zmienia firm_id. Wymaga Node z modułem node:sqlite (lokalnie).
 */
async function main(): Promise<void> {
  const url = process.env.GROWTH_DATABASE_URL;
  const sqlitePath = process.env.TIDYROW_SQLITE;
  if (!url || !sqlitePath) throw new Error('Wymagane GROWTH_DATABASE_URL i TIDYROW_SQLITE');

  const pool = new pg.Pool({ connectionString: url, max: 1 });
  let records;
  try {
    records = await loadLinkaroRecords(pool);
  } finally {
    await pool.end();
  }
  const firms = loadTidyrowFirms(sqlitePath);
  const { companies, candidates } = records;

  const report = buildIdentityReport({ companies, candidates, tidyrowFirms: firms });
  const kinds = report.tidyrow.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.kind]: (acc[r.kind] ?? 0) + 1 }), {});
  const summary = {
    linkaro_companies: companies.length,
    linkaro_candidates: candidates.length,
    tidyrow_firms: firms.length,
    identities: report.identities.length,
    identities_with_multiple_companies: report.identities.filter((i) => i.companyIds.length > 1).length,
    tidyrow_resolution: kinds,
    duplicate_risks: report.duplicateRisks,
    proposals: report.proposals,
    ignored_shared_domains: report.ignoredSharedDomains,
    unique_domains: report.uniqueDomains.length,
    unlinked_tidyrow: report.tidyrow.filter((r) => r.kind === 'unlinked').map((r) => firms.find((f) => f.firm_id === r.firmId)?.company_name),
    candidate_not_promoted: report.tidyrow.filter((r) => r.kind === 'candidate_not_promoted').map((r) => firms.find((f) => f.firm_id === r.firmId)?.company_name),
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
