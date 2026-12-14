import type pg from 'pg';
import { insertCompany } from '../companies.js';
import { normalizeFacebookUrl } from '../facebook.js';
import { domainOf, isFreeEmailDomain, normalizeName, normalizePostcode } from '../normalize.js';
import { normalizeChNumber } from './company-number.js';
import { MANUAL_FIELDS } from '../manual-edit.js';
import { duplicatesOf, planManualData, writeManualData, type CompanyValues, type ManualDataPlan, type PromotionBundle } from './promotion-data.js';

/**
 * Kontrolowana promocja jednego leada bez company_id:
 * tożsamość (numer CH) → dopasowanie istniejącej firmy → LUB utworzenie rekordu firmy → przypisanie company_id.
 * Brak e-maila nie blokuje; brak solidnej tożsamości, zgody człowieka albo konflikt blokuje.
 * Ręczne dane z Company 360 (pakiet) trafiają do firmy w tej samej transakcji; bez pakietu nie ma zapisu.
 * Ponowne uruchomienie nie tworzy drugiej firmy – najwyżej uzupełnia brakujące ręczne dane (`sync_manual`).
 * Nic nie jest wysyłane, scalane ani usuwane; historia zostaje bez zmian.
 */

export type PromotionAction = 'create' | 'link_existing' | 'sync_manual' | 'blocked';

export interface LeadPromotionPlan {
  leadId: number;
  name: string | null;
  chNumber: string | null;
  action: PromotionAction;
  companyId: string | null;
  matchInCompanies: string | null;
  matchInAwaiting: string | null;
  conflict: string | null;
  /** Ręczne pola, które zostaną (lub zostały) zapisane w firmie. */
  manualFields: string[];
  /** Utworzenie lub powiązanie jest dozwolone (tożsamość + zgoda człowieka + brak konfliktu). */
  safe: boolean;
}

interface LeadRow {
  id: string;
  company_id: string | null;
  candidate_id: string | null;
  display_name: string | null;
  ch_number: string | null;
  website: string | null;
  facebook: string | null;
  presence_class: string | null;
  approval_status: string;
}

interface Match {
  id: string;
  company_number: string | null;
  domain: string | null;
  name_norm: string;
}

async function findMatches(db: pg.Pool | pg.PoolClient, table: 'companies' | 'companies_awaiting_contact', ch: string | null, domain: string | null, nameNorm: string, outward: string | null): Promise<Match[]> {
  return (await db.query<Match>(
    `SELECT id, company_number, domain, name_norm FROM ${table}
      WHERE ($1::text IS NOT NULL AND upper(company_number) = $1)
         OR ($2::text IS NOT NULL AND domain = $2)
         OR ($3::text <> '' AND name_norm = $3 AND $4::text IS NOT NULL AND postcode_outward = $4)
      ORDER BY created_at LIMIT 5`,
    [ch, domain, nameNorm, outward],
  )).rows;
}

async function evaluate(db: pg.Pool | pg.PoolClient, leadId: number, forUpdate: boolean, bundle: PromotionBundle | null) {
  const lead = (await db.query<LeadRow>(
    `SELECT id::text AS id, company_id, candidate_id, display_name, ch_number, website, facebook, presence_class, approval_status
       FROM lead_assessments WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
    [leadId],
  )).rows[0];
  if (!lead) throw new Error(`Nie ma leada ${leadId}`);
  const candidate = lead.candidate_id
    ? (await db.query<{ source_code: string; source_ref: string; postcode: string | null; city: string | null; sic_codes: string[] | null; source_url: string | null; retrieved_at: Date }>(
        'SELECT source_code, source_ref, postcode, city, sic_codes, source_url, retrieved_at FROM discovery_candidates WHERE id = $1',
        [lead.candidate_id],
      )).rows[0] ?? null
    : null;

  const ch = normalizeChNumber(lead.ch_number)?.canonical ?? null;
  const name = lead.display_name?.trim() || null;
  const rawDomain = domainOf(null, lead.website ?? undefined);
  const domain = rawDomain && !isFreeEmailDomain(rawDomain) ? rawDomain : null;
  const nameNorm = name ? normalizeName(name) : '';
  const outward = normalizePostcode(candidate?.postcode ?? undefined).outward;

  const inCompanies = await findMatches(db, 'companies', ch, domain, nameNorm, outward);
  const inAwaiting = await findMatches(db, 'companies_awaiting_contact', ch, domain, nameNorm, outward);
  const byNumber = ch ? inCompanies.filter((m) => m.company_number?.toUpperCase() === ch) : [];

  const plan: LeadPromotionPlan = {
    leadId,
    name,
    chNumber: ch,
    action: 'blocked',
    companyId: lead.company_id,
    matchInCompanies: inCompanies[0]?.id ?? null,
    matchInAwaiting: inAwaiting[0]?.id ?? null,
    conflict: null,
    manualFields: [],
    safe: false,
  };
  if (lead.company_id) plan.action = 'sync_manual';
  else if (!name || !ch) plan.conflict = 'brak solidnej tożsamości (nazwa i numer CH)';
  else if (inAwaiting.length > 0) plan.conflict = 'dopasowanie w kolejce companies_awaiting_contact – decyzja człowieka';
  else if (byNumber.length === 1) plan.action = 'link_existing';
  else if (inCompanies.length > 0) plan.conflict = 'podobna firma (domena lub nazwa) z innym/brakującym numerem CH';
  else plan.action = 'create';
  if (plan.action !== 'blocked' && lead.approval_status !== 'approved') {
    plan.conflict = `lead nie jest zatwierdzony (${lead.approval_status})`;
  }
  if (plan.action === 'link_existing') plan.companyId = byNumber[0]!.id;
  let manual: ManualDataPlan = { write: [], conflicts: [] };
  if (bundle && plan.action !== 'blocked') {
    if (bundle.lead_id !== leadId || normalizeChNumber(bundle.ch_number)?.canonical !== ch) manual.conflicts.push('pakiet ręcznych danych dotyczy innego leada');
    else {
      const fresh = plan.action === 'create';
      const current: Partial<CompanyValues> = fresh
        ? { name, company_number: ch, website: lead.website, facebook_url: lead.facebook, postcode: candidate?.postcode ?? null, city: candidate?.city ?? null }
        : (await db.query<CompanyValues>(`SELECT ${MANUAL_FIELDS.join(', ')}, domain FROM companies WHERE id = $1`, [plan.companyId])).rows[0] ?? {};
      const done = fresh ? [] : (await db.query<{ field: string }>('SELECT DISTINCT field FROM company_manual_edits WHERE company_id = $1', [plan.companyId])).rows;
      manual = planManualData(bundle, current, fresh, new Set(done.map((row) => row.field)));
      manual.conflicts.push(...await duplicatesOf(db, manual.write, fresh ? null : plan.companyId));
    }
  }
  if (manual.conflicts.length) plan.conflict = `NEEDS HUMAN REVIEW – ${manual.conflicts.join('; ')}`;
  plan.manualFields = manual.write.map((item) => item.field);
  plan.safe = plan.action !== 'blocked' && plan.conflict === null;
  return { plan, lead, candidate, manual };
}

/** Dry-run: tylko odczyt. */
export async function planLeadPromotion(db: pg.Pool | pg.PoolClient, leadId: number, bundle: PromotionBundle | null = null): Promise<LeadPromotionPlan> {
  return (await evaluate(db, leadId, false, bundle)).plan;
}

/** Wykonuje promocję jednego leada w jednej transakcji. Wymaga wskazania osoby, która ją zleciła. */
export async function promoteLead(pool: pg.Pool, leadId: number, decidedBy: string, bundle: PromotionBundle): Promise<LeadPromotionPlan> {
  const by = decidedBy.trim();
  if (by.length < 2) throw new Error('Wymagane imię osoby zlecającej promocję');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('lead-promotion'))`);
    const { plan, lead, candidate, manual } = await evaluate(client, leadId, true, bundle);
    if (!plan.safe) {
      await client.query('ROLLBACK');
      return plan;
    }
    if (plan.action === 'create') {
      const sourceCode = candidate?.source_code ?? 'manual';
      const sourceRef = candidate?.source_ref ?? `lead-${lead.id}`;
      const result = await insertCompany(client, {
        sourceCode,
        sourceRef,
        name: plan.name!,
        website: lead.website,
        facebookUrl: lead.facebook ? normalizeFacebookUrl(lead.facebook) : null,
        postcodeRaw: candidate?.postcode ?? null,
        city: candidate?.city ?? null,
        companyNumber: plan.chNumber,
        sourceUrl: candidate?.source_url ?? null,
        sourceRetrievedAt: candidate?.retrieved_at ?? null,
        sicCodes: candidate?.sic_codes ?? null,
      });
      if (!result.inserted) throw new Error(`Nie utworzono firmy (${result.skipped ?? 'konflikt źródła'})`);
      plan.companyId = (await client.query<{ id: string }>('SELECT id FROM companies WHERE source_code = $1 AND source_ref = $2', [sourceCode, sourceRef])).rows[0]!.id;
      // Promocja nie uruchamia automatycznego wzbogacania: to osobna zgoda człowieka (odwracalne: 'pending').
      await client.query(`UPDATE companies SET enrichment_status = 'skipped', enrichment_last_error = 'wstrzymane przy promocji leada – wymaga osobnej zgody' WHERE id = $1`, [plan.companyId]);
    }
    await writeManualData(client, plan.companyId!, manual.write);
    await client.query('UPDATE lead_assessments SET company_id = $2 WHERE id = $1', [leadId, plan.companyId]);
    if (lead.candidate_id) {
      await client.query(
        `UPDATE discovery_candidates SET status = 'promoted', promoted_company_id = $2, updated_at = now() WHERE id = $1 AND promoted_company_id IS NULL`,
        [lead.candidate_id, plan.companyId],
      );
    }
    await client.query(
      `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', 'lead_promoted', $1, $2)`,
      [plan.companyId, JSON.stringify({ lead_id: leadId, decided_by: by, action: plan.action, manual_fields: plan.manualFields, notes: bundle.fields.filter((item) => !item.verified && item.evidence).map((item) => [item.field, item.evidence]) })],
    );
    await client.query('COMMIT');
    return plan;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
