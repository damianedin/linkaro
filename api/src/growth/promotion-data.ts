import type pg from 'pg';
import { z } from 'zod';
import { MANUAL_FIELDS, normaliseManual, planManualEdit, type ManualField } from '../manual-edit.js';
import { normalizeName } from '../normalize.js';
import { normalizeChNumber } from './company-number.js';

/**
 * Ręczne dane z Company 360 przy kontrolowanej promocji. Zasady:
 *  - z dowodem → zapis z dowodem (w Company 360 pozostaje potwierdzone); e-mail i tak zostaje needs_review;
 *  - bez dowodu → zapis bez dowodu (nigdy nie staje się potwierdzone);
 *  - konflikt z tożsamością, źródłem, istniejącą firmą albo inną firmą → cała promocja do przeglądu człowieka;
 *  - pole, które ma już ręczny wpis w LINKARO, nie jest ruszane (idempotencja i ochrona nowszych zmian).
 */
export const promotionBundleSchema = z.object({
  version: z.literal(1),
  lead_id: z.number().int().positive(),
  ch_number: z.string(),
  fields: z.array(z.object({
    field: z.enum(MANUAL_FIELDS),
    value: z.string().max(300).nullable(),
    verified: z.boolean(),
    evidence: z.string().max(300).nullable(),
    entered_by: z.string().trim().min(2).max(80),
    entered_at: z.iso.datetime(),
  })),
});
export type PromotionBundle = z.infer<typeof promotionBundleSchema>;
export type PromotionField = PromotionBundle['fields'][number];

export type CompanyValues = Record<ManualField, string | null> & { domain: string | null };

export interface ManualDataPlan {
  write: PromotionField[];
  conflicts: string[];
}

const host = (url: string): string => url.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0]!;
const sameValue = (field: ManualField, a: string, b: string): boolean => {
  if (field === 'name') return normalizeName(a) === normalizeName(b);
  if (field === 'company_number') return normalizeChNumber(a)?.canonical === normalizeChNumber(b)?.canonical;
  if (field === 'phone') return a.replace(/\D/g, '') === b.replace(/\D/g, '');
  if (field === 'website') return host(a) === host(b);
  return a.trim().toLowerCase().replace(/\/+$/, '') === b.trim().toLowerCase().replace(/\/+$/, '');
};

/**
 * `current` = istniejąca firma albo (przy tworzeniu) dane leada; `fresh` = firma dopiero powstaje, więc ręczna wartość
 * wygrywa z automatyczną o tym samym znaczeniu.
 */
export function planManualData(bundle: PromotionBundle, current: Partial<CompanyValues>, fresh: boolean, alreadyManual: ReadonlySet<string>): ManualDataPlan {
  const plan: ManualDataPlan = { write: [], conflicts: [] };
  for (const item of bundle.fields) {
    if (alreadyManual.has(item.field)) continue;
    let value: string | null;
    try {
      value = normaliseManual(item.field, item.value);
    } catch {
      plan.conflicts.push(`${item.field}: niepoprawna wartość`);
      continue;
    }
    const held = current[item.field] ?? null;
    const identity = item.field === 'name' || item.field === 'company_number';
    const sourced = item.field === 'website' || item.field === 'facebook_url';
    if (held !== null && (value === null || !sameValue(item.field, held, value)) && (!fresh || identity || (sourced && value !== null))) {
      plan.conflicts.push(`${item.field}: ręczna wartość różni się od istniejącej`);
      continue;
    }
    if (value === null && held === null) continue;
    plan.write.push({ ...item, value });
  }
  return plan;
}

/** Inna firma z tym samym telefonem, e-mailem albo domeną strony → decyzja człowieka (bez merge). */
export async function duplicatesOf(db: pg.Pool | pg.PoolClient, fields: PromotionField[], companyId: string | null): Promise<string[]> {
  const out: string[] = [];
  for (const { field, value } of fields) {
    if (!value) continue;
    const condition = field === 'phone' ? `regexp_replace(coalesce(phone, ''), '\\D', '', 'g') = regexp_replace($1, '\\D', '', 'g')`
      : field === 'email' ? 'lower(email) = lower($1)'
        : field === 'website' ? `regexp_replace(lower(coalesce(website, '')), '^https?://(www\\.)?([^/?#]*).*$', '\\2') = $1` : null;
    if (!condition) continue;
    const found = await db.query(`SELECT 1 FROM companies WHERE ${condition} AND ($2::uuid IS NULL OR id <> $2::uuid) LIMIT 1`, [field === 'website' ? host(value) : value, companyId]);
    if (found.rows.length) out.push(`${field}: inna firma ma już tę wartość`);
  }
  return out;
}

/** Zapis w transakcji wywołującego: kolumny + dziennik z pierwotnym autorem i datą. */
export async function writeManualData(client: pg.PoolClient, companyId: string, fields: PromotionField[]): Promise<void> {
  for (const item of fields) {
    const current = (await client.query<CompanyValues>(`SELECT ${MANUAL_FIELDS.join(', ')}, domain FROM companies WHERE id = $1`, [companyId])).rows[0]!;
    const held = current[item.field] ?? null;
    if (item.value !== held) {
      const { sets } = planManualEdit(current, { [item.field]: item.value }, undefined, item.entered_by);
      const params: unknown[] = [companyId];
      const assignments = sets.map(([column, v]) => { params.push(v); return `${column} = $${params.length}`; });
      await client.query(`UPDATE companies SET ${assignments.join(', ')}, updated_at = now() WHERE id = $1`, params);
    }
    const note = item.evidence?.trim() ?? '';
    const evidence = item.verified && note ? (note.length >= 10 ? note : `Dowód (${item.entered_by}): ${note}`).slice(0, 300) : null;
    const insert = (kind: 'edit' | 'verify') => client.query(
      `INSERT INTO company_manual_edits (company_id, field, kind, old_value, new_value, evidence, changed_by, changed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [companyId, item.field, kind, kind === 'edit' ? held : null, item.value, evidence, item.entered_by, item.entered_at],
    );
    await insert('edit');
    if (item.field === 'website' && item.value && evidence) {
      await insert('verify');
      await client.query(`UPDATE companies SET website_status = 'confirmed', website_retrieved_at = $2 WHERE id = $1`, [companyId, item.entered_at]);
    }
  }
}
