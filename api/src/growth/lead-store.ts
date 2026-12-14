import type pg from 'pg';
import type { QueuedLead } from './discovery-v2.js';

/**
 * Trwały zapis Lead Intelligence (tabela lead_assessments, migracja 023 – WSTRZYMANA).
 * Kolejka do akceptacji człowieka; moduł nie kontaktuje się z firmami i nie zmienia firm ani kandydatów.
 * Ponowna ocena aktualizuje tylko wiersze 'pending' – decyzja człowieka (approved/rejected) nigdy nie jest nadpisywana.
 */

const SYSTEM_ACTOR = /^(system|n8n|cron|worker|auto|bot)(:|$)/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class LeadDecisionError extends Error {}

export async function leadTablesExist(pool: pg.Pool): Promise<boolean> {
  const row = (await pool.query<{ ok: boolean }>(
    `SELECT to_regclass('public.lead_assessments') IS NOT NULL AND to_regclass('public.discovery_v2_runs') IS NOT NULL AS ok`,
  )).rows[0];
  return row?.ok === true;
}

/** Zapisuje oceny; zwraca liczbę wstawionych i zaktualizowanych (pending) wierszy. */
export async function upsertLeads(pool: pg.Pool, leads: readonly QueuedLead[], runId: number | null): Promise<{ inserted: number; updated: number; keptDecided: number }> {
  let inserted = 0;
  let updated = 0;
  let keptDecided = 0;
  for (const { business, lead } of leads) {
    const linkaro = business.records.find((record) => record.source === 'linkaro' && UUID.test(record.external_id));
    const result = await pool.query<{ inserted: boolean }>(
      `INSERT INTO lead_assessments (identity_key, company_id, display_name, ch_number, website, facebook, presence_class,
                                     potential_tidyrow_website_lead, tidyrow_lead_score, lead_reasons, recommended_service,
                                     recommended_package, estimated_price_from, basis, website_health, sources, discovery_run_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
       ON CONFLICT (identity_key) DO UPDATE SET
            company_id = coalesce(EXCLUDED.company_id, lead_assessments.company_id),
            display_name = EXCLUDED.display_name, website = EXCLUDED.website, facebook = EXCLUDED.facebook,
            presence_class = EXCLUDED.presence_class, potential_tidyrow_website_lead = EXCLUDED.potential_tidyrow_website_lead,
            tidyrow_lead_score = EXCLUDED.tidyrow_lead_score, lead_reasons = EXCLUDED.lead_reasons,
            recommended_service = EXCLUDED.recommended_service, recommended_package = EXCLUDED.recommended_package,
            estimated_price_from = EXCLUDED.estimated_price_from, basis = EXCLUDED.basis, website_health = EXCLUDED.website_health,
            sources = EXCLUDED.sources, discovery_run_id = EXCLUDED.discovery_run_id, assessed_at = now()
          WHERE lead_assessments.approval_status = 'pending'
       RETURNING (xmax = 0) AS inserted`,
      [
        business.key, linkaro?.external_id ?? null, business.legal_name ?? business.trading_name, business.ch_number,
        business.website, business.facebook, business.presence, business.potential_tidyrow_website_lead,
        lead.tidyrow_lead_score, lead.lead_reasons, lead.recommended_service, lead.recommended_package,
        lead.estimated_price_from, lead.basis, lead.website_health, business.sources, runId,
      ],
    );
    const row = result.rows[0];
    if (!row) keptDecided += 1;
    else if (row.inserted) inserted += 1;
    else updated += 1;
  }
  return { inserted, updated, keptDecided };
}

export async function decideLead(pool: pg.Pool, id: number, decision: { approve: boolean; decidedBy: string }): Promise<void> {
  if (!decision.decidedBy.trim() || SYSTEM_ACTOR.test(decision.decidedBy)) throw new LeadDecisionError('decyzję podejmuje wyłącznie człowiek');
  const result = await pool.query(
    `UPDATE lead_assessments SET approval_status = $2, decided_by = $3, decided_at = now()
      WHERE id = $1 AND approval_status = 'pending'`,
    [id, decision.approve ? 'approved' : 'rejected', decision.decidedBy.trim()],
  );
  if (result.rowCount !== 1) throw new LeadDecisionError('ocena nie istnieje albo została już rozstrzygnięta');
}

export async function leadQueue(pool: pg.Pool, options: { status?: 'pending' | 'approved' | 'rejected'; limit?: number } = {}) {
  const rows = await pool.query(
    `SELECT id, identity_key, company_id, display_name, ch_number, website, facebook, presence_class, potential_tidyrow_website_lead,
            tidyrow_lead_score, lead_reasons, recommended_service, recommended_package, estimated_price_from, human_approval_required,
            basis, website_health, sources, approval_status, decided_by, decided_at, assessed_at
       FROM lead_assessments WHERE approval_status = $1
      ORDER BY tidyrow_lead_score DESC, assessed_at DESC LIMIT $2`,
    [options.status ?? 'pending', Math.min(options.limit ?? 200, 1000)],
  );
  return rows.rows;
}

export async function leadSummary(db: pg.Pool | pg.PoolClient) {
  const grouped = async (column: string) => Object.fromEntries((await db.query<{ k: string | null; n: string }>(
    `SELECT ${column} AS k, count(*) AS n FROM lead_assessments GROUP BY 1`,
  )).rows.map((row) => [row.k ?? 'null', Number(row.n)]));
  const reasons = Object.fromEntries((await db.query<{ k: string; n: string }>(
    `SELECT unnest(lead_reasons) AS k, count(*) AS n FROM lead_assessments GROUP BY 1`,
  )).rows.map((row) => [row.k, Number(row.n)]));
  return {
    byApproval: await grouped('approval_status'),
    byPackage: await grouped('recommended_package'),
    byPresence: await grouped('presence_class'),
    byReason: reasons,
    potentialWebsiteLeads: Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM lead_assessments WHERE potential_tidyrow_website_lead`)).rows[0]!.n),
  };
}
