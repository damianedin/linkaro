import type pg from 'pg';
import { z } from 'zod';
import { assessLead, type LeadAssessment } from './lead-intelligence.js';

/**
 * Lead Intelligence dla firm już audytowanych w Tidyrow (plik `tidyrow_audit_lead_signals` z `tidyrow audit-leads`).
 * Ocena liczona TU, tym samym `assessLead` co w Discovery v2 – Tidyrow podaje tylko sygnały z audytu.
 * Zapis tworzy wyłącznie NOWE wiersze lead_assessments ze statusem 'pending' (HUMAN_APPROVAL):
 *  - istniejąca ocena (ten sam identity_key) nie jest zmieniana – ani oczekująca, ani zdecydowana,
 *  - firma, która ma już ocenę pod innym kluczem (company_id/candidate_id), jest pomijana (bez duplikatów),
 *  - nikt nie jest kontaktowany; firmy ani kandydaci nie są zmieniani.
 */

const signalsSchema = z.object({
  reachable: z.boolean(),
  https: z.boolean(),
  responseMs: z.number().int().min(0).nullable(),
  htmlBytes: z.number().int().min(0),
  mobileViewport: z.boolean(),
  analytics: z.array(z.string().max(60)).max(20),
  seo: z.object({ title: z.boolean(), metaDescription: z.boolean(), h1: z.boolean(), titleLength: z.number().int().min(0).max(5000) }),
  leadCapture: z.boolean(),
  booking: z.array(z.string().max(60)).max(20),
  thin: z.boolean(),
  staleYear: z.number().int().nullable(),
});
const uuid = z.string().uuid();
const proposalSchema = z.object({
  identity_key: z.string().min(3).max(300).regex(/^(ch:[A-Z0-9]{8}|src:[a-z_]+:[A-Za-z0-9._:-]+)$/),
  company_id: uuid.nullable(),
  candidate_id: uuid.nullable(),
  display_name: z.string().min(1).max(300),
  ch_number: z.string().regex(/^[A-Z0-9]{8}$/).nullable(),
  website: z.string().url().max(500).refine((value) => /^https?:\/\//i.test(value), 'tylko http(s)'),
  facebook: z.string().max(500).nullable(),
  presence_class: z.enum(['website_facebook', 'website_only']),
  signals: signalsSchema,
  audit: z.object({ firm_id: z.string().min(1).max(100), audit_id: z.number().int().positive(), score: z.number().int().min(0).max(100).nullable(), grade: z.string().max(2).nullable(), date: z.string().max(40), status: z.string().max(40) }),
  sources: z.array(z.string().max(120)).max(30),
});
export const auditLeadFileSchema = z.object({
  version: z.literal(1),
  kind: z.literal('tidyrow_audit_lead_signals'),
  generated_at: z.string(),
  proposals: z.array(proposalSchema).max(5000),
});
export type AuditLeadFile = z.infer<typeof auditLeadFileSchema>;
type Proposal = AuditLeadFile['proposals'][number];

export interface AuditLeadRow {
  identity_key: string;
  display_name: string;
  audit: Proposal['audit'];
  lead: LeadAssessment;
  action: 'insert' | 'skip_existing_key' | 'skip_existing_company' | 'skip_not_qualified';
}

export function assessAuditProposal(proposal: Proposal): LeadAssessment {
  return assessLead({ presence: proposal.presence_class, website: proposal.signals, active: true });
}

/** Zapis dozwolony tylko na kopii mala_test*, chyba że właściciel zatwierdził zapis produkcyjny (osobna flaga). */
export function assertWritable(databaseName: string, productionApproved: boolean): void {
  if (productionApproved) return;
  if (!/^mala_test[a-z0-9_]*$/.test(databaseName)) throw new Error(`Zapis dozwolony tylko na bazie mala_test* (bez zgody właściciela), nie na ${databaseName}`);
}

export async function importAuditLeads(
  pool: pg.Pool,
  file: unknown,
  options: { apply: boolean; databaseName: string; productionApproved?: boolean; includeUnqualified?: boolean },
): Promise<{ rows: AuditLeadRow[]; counts: Record<AuditLeadRow['action'], number>; applied: boolean }> {
  const parsed = auditLeadFileSchema.parse(file);
  if (options.apply) assertWritable(options.databaseName, options.productionApproved === true);
  const client = await pool.connect();
  const rows: AuditLeadRow[] = [];
  try {
    await client.query(options.apply ? 'BEGIN' : 'BEGIN READ ONLY');
    const existing = await client.query<{ identity_key: string; company_id: string | null; candidate_id: string | null }>(
      `SELECT identity_key, company_id::text, candidate_id::text FROM lead_assessments`,
    );
    const keys = new Set(existing.rows.map((row) => row.identity_key));
    const companies = new Set(existing.rows.flatMap((row) => [row.company_id, row.candidate_id].filter((v): v is string => Boolean(v))));
    // Istniejące firmy/kandydaci (klucz obcy): nieznany identyfikator zapisujemy jako NULL zamiast przerywać import.
    const knownCompanies = new Set((await client.query<{ id: string }>(`SELECT id::text AS id FROM companies`)).rows.map((row) => row.id));
    const knownCandidates = new Set((await client.query<{ id: string }>(`SELECT id::text AS id FROM discovery_candidates`)).rows.map((row) => row.id));
    for (const proposal of parsed.proposals) {
      const lead = assessAuditProposal(proposal);
      const owners = [proposal.company_id, proposal.candidate_id].filter((v): v is string => Boolean(v));
      const action: AuditLeadRow['action'] = keys.has(proposal.identity_key) ? 'skip_existing_key'
        : owners.some((id) => companies.has(id)) ? 'skip_existing_company'
        : !lead.qualified && !options.includeUnqualified ? 'skip_not_qualified'
        : 'insert';
      rows.push({ identity_key: proposal.identity_key, display_name: proposal.display_name, audit: proposal.audit, lead, action });
      if (action !== 'insert') continue;
      keys.add(proposal.identity_key);
      owners.forEach((id) => companies.add(id));
      if (!options.apply) continue;
      await client.query(
        `INSERT INTO lead_assessments (identity_key, company_id, candidate_id, display_name, ch_number, website, facebook, presence_class,
                                       potential_tidyrow_website_lead, tidyrow_lead_score, lead_reasons, recommended_service,
                                       recommended_package, estimated_price_from, basis, website_health, sources)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10, $11, $12, $13, 'homepage_signals', $14, $15)
         ON CONFLICT (identity_key) DO NOTHING`,
        [
          proposal.identity_key,
          proposal.company_id && knownCompanies.has(proposal.company_id) ? proposal.company_id : null,
          proposal.candidate_id && knownCandidates.has(proposal.candidate_id) ? proposal.candidate_id : null,
          proposal.display_name, proposal.ch_number, proposal.website, proposal.facebook, proposal.presence_class,
          lead.tidyrow_lead_score, lead.lead_reasons, lead.recommended_service, lead.recommended_package,
          lead.estimated_price_from, lead.website_health, [...new Set([...proposal.sources, `tidyrow:audit:${proposal.audit.audit_id}`])],
        ],
      );
    }
    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  const counts = { insert: 0, skip_existing_key: 0, skip_existing_company: 0, skip_not_qualified: 0 };
  for (const row of rows) counts[row.action] += 1;
  return { rows, counts, applied: options.apply };
}
