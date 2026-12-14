import type pg from 'pg';
import { z } from 'zod';
import { assertWritable } from './audit-leads-import.js';
import { LEAD_REASONS, TIDYROW_PACKAGES } from './lead-intelligence.js';

/**
 * Historia Lead Intelligence: ocena PRZED audytem → audyt Tidyrow → ocena PO audycie (migracja 024).
 * Plik wejściowy `tidyrow_post_audit_lead_intelligence` powstaje w Tidyrow z tej samej funkcji co Company 360
 * (tylko audyty kompletne: stan `final`, cena z Pricing Engine).
 *  - lead_assessments NIE jest zmieniana (ocena sprzed audytu zostaje),
 *  - zapis to wyłącznie INSERT do lead_assessment_history; ten sam audyt nie tworzy drugiego wpisu,
 *  - brak wpisu 'pre_audit' (np. lead dodany po migracji) jest uzupełniany z lead_assessments przed wpisem 'post_audit',
 *  - domyślnie DRY-RUN (BEGIN READ ONLY); zapis tylko mala_test* albo za zgodą właściciela (osobna flaga).
 */

const packageIds = TIDYROW_PACKAGES.map((pkg) => pkg.id) as [string, ...string[]];
const itemSchema = z.object({
  lead_id: z.string().regex(/^\d+$/),
  identity_key: z.string().min(3).max(300).nullable(),
  state: z.literal('final'),
  score: z.number().int().min(0).max(100),
  reasons: z.array(z.enum(LEAD_REASONS)).max(20),
  recommended_service: z.string().max(60),
  package: z.enum(packageIds),
  price_from: z.number().int().min(0),
  audit: z.object({ firm_id: z.string().min(1).max(100), audit_id: z.number().int().positive(), score: z.number().int().min(0).max(100).nullable(), date: z.string().max(40), status: z.literal('ok') }),
});
export const postAuditFileSchema = z.object({
  version: z.literal(1),
  kind: z.literal('tidyrow_post_audit_lead_intelligence'),
  generated_at: z.string(),
  items: z.array(itemSchema).max(5000),
});

export interface PostAuditHistoryRow {
  lead_id: string;
  name: string | null;
  before: { score: number; reasons: string[]; package: string; price_from: number } | null;
  after: { score: number; reasons: string[]; package: string; price_from: number; audit_id: number };
  action: 'insert' | 'skip_already_recorded' | 'skip_unknown_lead' | 'skip_identity_mismatch';
  pre_audit_backfill: boolean;
}

export async function recordPostAuditHistory(
  pool: pg.Pool,
  file: unknown,
  options: { apply: boolean; databaseName: string; productionApproved?: boolean; recordedBy: string },
): Promise<{ rows: PostAuditHistoryRow[]; counts: Record<PostAuditHistoryRow['action'], number>; applied: boolean; migration_024: boolean }> {
  const parsed = postAuditFileSchema.parse(file);
  if (options.apply) assertWritable(options.databaseName, options.productionApproved === true);
  const client = await pool.connect();
  const rows: PostAuditHistoryRow[] = [];
  let migrated = false;
  try {
    await client.query(options.apply ? 'BEGIN' : 'BEGIN READ ONLY');
    // Dry-run przed migracją 024 (np. na produkcji): podgląd bez tabeli historii; zapis wymaga migracji.
    const hasTable = (await client.query<{ t: string | null }>(`SELECT to_regclass('lead_assessment_history')::text AS t`)).rows[0]!.t !== null;
    migrated = hasTable;
    if (options.apply && !hasTable) throw new Error('Brak tabeli lead_assessment_history: najpierw migracja 024 (za zgodą właściciela)');
    for (const item of parsed.items) {
      const lead = (await client.query<{ id: string; identity_key: string; display_name: string | null; tidyrow_lead_score: number; lead_reasons: string[]; recommended_service: string; recommended_package: string; estimated_price_from: number; basis: string; assessed_at: Date }>(
        `SELECT id::text, identity_key, display_name, tidyrow_lead_score, lead_reasons, recommended_service, recommended_package, estimated_price_from, basis, assessed_at
           FROM lead_assessments WHERE id = $1`, [item.lead_id])).rows[0];
      const after = { score: item.score, reasons: item.reasons, package: item.package, price_from: item.price_from, audit_id: item.audit.audit_id };
      if (!lead) { rows.push({ lead_id: item.lead_id, name: null, before: null, after, action: 'skip_unknown_lead', pre_audit_backfill: false }); continue; }
      const before = { score: lead.tidyrow_lead_score, reasons: lead.lead_reasons, package: lead.recommended_package, price_from: lead.estimated_price_from };
      if (item.identity_key && item.identity_key !== lead.identity_key) {
        rows.push({ lead_id: item.lead_id, name: lead.display_name, before, after, action: 'skip_identity_mismatch', pre_audit_backfill: false });
        continue;
      }
      const recorded = !hasTable ? { rowCount: 0 } : await client.query(`SELECT 1 FROM lead_assessment_history WHERE lead_assessment_id = $1 AND phase = 'post_audit' AND audit_firm_id = $2 AND audit_id = $3`,
        [lead.id, item.audit.firm_id, item.audit.audit_id]);
      const hasPre = hasTable && (await client.query(`SELECT 1 FROM lead_assessment_history WHERE lead_assessment_id = $1 AND phase = 'pre_audit'`, [lead.id])).rowCount! > 0;
      const action = recorded.rowCount ? 'skip_already_recorded' : 'insert';
      rows.push({ lead_id: item.lead_id, name: lead.display_name, before, after, action, pre_audit_backfill: action === 'insert' && !hasPre });
      if (action !== 'insert' || !options.apply) continue;
      if (!hasPre) {
        await client.query(
          `INSERT INTO lead_assessment_history (lead_assessment_id, identity_key, phase, tidyrow_lead_score, lead_reasons, recommended_service,
                                                recommended_package, price_from_gbp, price_source, source, recorded_by, recorded_at)
                VALUES ($1, $2, 'pre_audit', $3, $4, $5, $6, $7, 'lead_intelligence_pre_audit', $8, $9, $10) ON CONFLICT DO NOTHING`,
          [lead.id, lead.identity_key, lead.tidyrow_lead_score, lead.lead_reasons, lead.recommended_service, lead.recommended_package,
            lead.estimated_price_from, `lead_assessments (${lead.basis})`, options.recordedBy, lead.assessed_at],
        );
      }
      await client.query(
        `INSERT INTO lead_assessment_history (lead_assessment_id, identity_key, phase, tidyrow_lead_score, lead_reasons, recommended_service,
                                              recommended_package, price_from_gbp, price_source, source, audit_firm_id, audit_id, audit_score, audit_date, recorded_by)
              VALUES ($1, $2, 'post_audit', $3, $4, $5, $6, $7, 'pricing_engine', $8, $9, $10, $11, $12, $13) ON CONFLICT DO NOTHING`,
        [lead.id, lead.identity_key, item.score, item.reasons, item.recommended_service, item.package, item.price_from,
          `tidyrow:audit:${item.audit.audit_id}`, item.audit.firm_id, item.audit.audit_id, item.audit.score, item.audit.date, options.recordedBy],
      );
    }
    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  const counts = { insert: 0, skip_already_recorded: 0, skip_unknown_lead: 0, skip_identity_mismatch: 0 };
  for (const row of rows) counts[row.action] += 1;
  return { rows, counts, applied: options.apply, migration_024: migrated };
}
