import pg from 'pg';
import { buildIdentityReport } from './identity.js';
import { loadLinkaroRecords, loadTidyrowFirms } from './identity-sources.js';
import { planTidyrowHandoff, type HandoffCompany } from './tidyrow-handoff.js';

/**
 * Plan przekazania LINKARO → Tidyrow. TYLKO ODCZYT: LINKARO w transakcji READ ONLY, Tidyrow (node:sqlite) readOnly.
 *   GROWTH_DATABASE_URL=… TIDYROW_SQLITE=… node dist/growth/tidyrow-handoff-cli.js [--json] [--approved-leads]
 * --approved-leads: tylko firmy z leadów zaakceptowanych przez człowieka (krok po HUMAN_APPROVAL).
 * Nie synchronizuje, nie kolejkuje audytów i nie zmienia scoringu.
 */
async function main(): Promise<void> {
  const url = process.env.GROWTH_DATABASE_URL;
  const sqlitePath = process.env.TIDYROW_SQLITE;
  if (!url || !sqlitePath) throw new Error('Wymagane GROWTH_DATABASE_URL i TIDYROW_SQLITE');
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const approvedOnly = process.argv.includes('--approved-leads');
    let buildLeads: string[] = [];
    const records = await loadLinkaroRecords(pool);
    const client = await pool.connect();
    let companies: HandoffCompany[];
    try {
      await client.query('BEGIN READ ONLY');
      companies = (await client.query<HandoffCompany>('SELECT id, name, website, website_status FROM companies')).rows;
      if (approvedOnly) {
        // Tylko leady zaakceptowane przez człowieka (lead_assessments, migracja 023). Bez strony → lead na budowę strony (bez audytu).
        const exists = (await client.query<{ ok: boolean }>(`SELECT to_regclass('public.lead_assessments') IS NOT NULL AS ok`)).rows[0]?.ok;
        if (!exists) throw new Error('--approved-leads wymaga tabeli lead_assessments (migracja 023)');
        const approved = (await client.query<{ company_id: string | null; display_name: string; website: string | null; recommended_package: string }>(
          `SELECT company_id, display_name, website, recommended_package FROM lead_assessments WHERE approval_status = 'approved'`,
        )).rows;
        const ids = new Set(approved.map((lead) => lead.company_id).filter((id): id is string => id !== null));
        companies = companies.filter((company) => ids.has(company.id));
        buildLeads = approved.filter((lead) => !lead.company_id || !lead.website).map((lead) => `${lead.display_name} (${lead.recommended_package})`);
      }
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const tidyrowFirms = loadTidyrowFirms(sqlitePath);
    const plan = planTidyrowHandoff({ companies, tidyrowFirms, identities: buildIdentityReport({ ...records, tidyrowFirms }) });
    if (process.argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify({ byStatus: plan.byStatus, byAction: plan.byAction, aliases: plan.items.filter((item) => item.alias).map((item) => item.alias), tidyrowWithoutCompany: plan.tidyrowWithoutCompany.length, ...(approvedOnly ? { websiteBuildLeadsWithoutAudit: buildLeads } : {}) }, null, 2)}\n`);
    for (const item of plan.items.filter((i) => i.action !== 'not_eligible' && i.action !== 'in_tidyrow')) {
      process.stdout.write(`${item.action.padEnd(17)} ${item.name} :: ${item.detail}\n`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
