import type pg from 'pg';
import { z } from 'zod';
import { normalizeFacebookUrl } from './facebook.js';
import { toHttpUrl } from './manual-company.js';
import { domainOf, normalizeEmail, normalizeName, normalizePostcode } from './normalize.js';
import type { ContactConflict, ContactPlan } from './enrichment/plan.js';

/**
 * Ręczna poprawka danych firmy z Company 360 (human override). LINKARO jest źródłem prawdy:
 * poprawka zmienia companies i jest zapisywana w company_manual_edits (migracja 025, tylko dopisywanie).
 * Zasady:
 *  - tylko istniejąca firma wskazana przez company_id (bez dopasowania po nazwie);
 *  - zmienia się wyłącznie przesłane pole; opcjonalne `expected` chroni przed nadpisaniem cudzej zmiany (409);
 *  - ręczna strona WWW dostaje website_status 'unknown' i website_source_url 'manual:<kto>' (URL PROVIDED MANUALLY),
 *    nigdy 'confirmed' – potwierdzenie to osobny krok z dowodem (manual-verify);
 *  - zmiana e-maila zdejmuje weryfikację (needs_review): bramka kolejki wysyłek zostaje w przeglądzie e-maili LINKARO;
 *  - nazwa prawna (name) nie jest tu edytowalna; nazwa handlowa ma osobne pole.
 */

export const MANUAL_FIELDS = ['name', 'trading_name', 'company_number', 'email', 'phone', 'website', 'facebook_url', 'instagram_url', 'contact_form_url', 'preferred_contact', 'address_line', 'city', 'postcode', 'country_code'] as const;
export type ManualField = (typeof MANUAL_FIELDS)[number];
export const VERIFY_FIELDS = ['email', 'phone', 'website', 'facebook_url', 'instagram_url', 'contact_form_url'] as const;

const value = z.union([z.string().max(300), z.null()]);
export const manualEditBody = z.object({
  changed_by: z.string().trim().min(2).max(80),
  changes: z.partialRecord(z.enum(MANUAL_FIELDS), value),
  expected: z.partialRecord(z.enum(MANUAL_FIELDS), value).optional(),
  evidence: z.string().trim().max(300).nullable().optional(),
}).strict();

export const manualVerifyBody = z.object({
  changed_by: z.string().trim().min(2).max(80),
  field: z.enum(VERIFY_FIELDS),
  value: z.string().min(1).max(300),
  evidence: z.string().trim().min(10).max(300),
}).strict();

export class ManualEditError extends Error {
  constructor(readonly code: 'VALIDATION' | 'NO_CHANGES' | 'STALE' | 'NOT_FOUND' | 'FIXTURE_READ_ONLY' | 'MIGRATION_NOT_APPLIED' | 'DUPLICATE' | 'VALUE_CHANGED', message: string) {
    super(message);
  }
}

/** Normalizacja i walidacja jednego pola. null = usunięcie wartości (pusty e-mail = brak adresu, migracja 026). */
export function normaliseManual(field: ManualField, raw: string | null): string | null {
  const text = raw === null ? '' : raw.trim();
  if (/[<>]/.test(text)) throw new ManualEditError('VALIDATION', `${field}: niedozwolone znaki < >`);
  if (text === '') {
    if (field === 'name') throw new ManualEditError('VALIDATION', 'Nazwa prawna nie może być pusta.');
    return null;
  }
  switch (field) {
    case 'email': {
      const email = normalizeEmail(text);
      if (!email) throw new ManualEditError('VALIDATION', 'Nieprawidłowy adres e-mail');
      return email;
    }
    case 'website': {
      const url = toHttpUrl(text);
      if (!url) throw new ManualEditError('VALIDATION', 'Nieprawidłowy adres strony WWW');
      return url;
    }
    case 'facebook_url': {
      const url = normalizeFacebookUrl(text);
      if (!url) throw new ManualEditError('VALIDATION', 'Nieprawidłowy adres strony na Facebooku');
      return url;
    }
    case 'instagram_url': {
      const handle = /^@?([A-Za-z0-9._]{1,30})$/.exec(text)?.[1]
        ?? /^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:[?#].*)?$/i.exec(text)?.[1];
      if (!handle) throw new ManualEditError('VALIDATION', 'Nieprawidłowy profil Instagram (@nazwa albo adres instagram.com/nazwa)');
      return `https://www.instagram.com/${handle}/`;
    }
    case 'phone':
      if (!/^\+?[0-9 ()-]{7,20}$/.test(text)) throw new ManualEditError('VALIDATION', 'Nieprawidłowy numer telefonu');
      return text.replace(/\s+/g, ' ');
    case 'postcode': {
      const { postcode } = normalizePostcode(text);
      if (!postcode) throw new ManualEditError('VALIDATION', 'Nieprawidłowy kod pocztowy UK');
      return postcode;
    }
    case 'city':
      if (text.length > 100) throw new ManualEditError('VALIDATION', 'Miasto: maks. 100 znaków');
      return text;
    case 'trading_name':
      if (text.length > 200) throw new ManualEditError('VALIDATION', 'Nazwa handlowa: maks. 200 znaków');
      return text;
    case 'address_line':
      return text;
    case 'name':
      if (text.length > 200) throw new ManualEditError('VALIDATION', 'Nazwa prawna: maks. 200 znaków');
      return text;
    case 'company_number': {
      const number = text.toUpperCase().replace(/\s+/g, '');
      if (!/^[A-Z0-9]{6,8}$/.test(number)) throw new ManualEditError('VALIDATION', 'Numer Companies House: 6–8 znaków alfanumerycznych');
      return number;
    }
    case 'country_code': {
      const code = /^(uk|united kingdom|great britain)$/i.test(text) ? 'GB' : text.toUpperCase();
      if (!/^[A-Z]{2}$/.test(code)) throw new ManualEditError('VALIDATION', 'Kraj: kod ISO, np. GB');
      return code;
    }
    case 'contact_form_url': {
      const url = toHttpUrl(text);
      if (!url) throw new ManualEditError('VALIDATION', 'Nieprawidłowy adres strony z formularzem');
      return url;
    }
    case 'preferred_contact': {
      const method = text.toUpperCase();
      if (!['EMAIL', 'PHONE', 'CONTACT_FORM', 'FACEBOOK', 'OTHER'].includes(method)) throw new ManualEditError('VALIDATION', 'Preferowany kanał: EMAIL, PHONE, CONTACT_FORM, FACEBOOK albo OTHER');
      return method;
    }
  }
}

export interface ManualEditPlan {
  changes: Array<{ field: ManualField; old_value: string | null; new_value: string | null }>;
  /** Kolumny companies do ustawienia (nazwa kolumny → wartość), łącznie ze skutkami ubocznymi. */
  sets: Array<[string, unknown]>;
}

/** Czysty plan zapisu: wyłącznie realnie zmienione pola + skutki uboczne (status strony, weryfikacja e-maila, domena). */
export function planManualEdit(current: Record<ManualField, string | null> & { domain: string | null }, changes: Partial<Record<ManualField, string | null>>, expected: Partial<Record<ManualField, string | null>> | undefined, by: string): ManualEditPlan {
  const plan: ManualEditPlan = { changes: [], sets: [] };
  for (const field of MANUAL_FIELDS) {
    if (!(field in changes)) continue;
    if (expected && field in expected && (expected[field] ?? null) !== (current[field] ?? null)) {
      throw new ManualEditError('STALE', `Pole ${field} zmieniło się w LINKARO od czasu otwarcia karty. Odśwież kartę i spróbuj ponownie.`);
    }
    const next = normaliseManual(field, changes[field] ?? null);
    if (next === (current[field] ?? null)) continue;
    plan.changes.push({ field, old_value: current[field] ?? null, new_value: next });
    plan.sets.push([field, next]);
    if (field === 'postcode') plan.sets.push(['postcode_outward', normalizePostcode(next ?? undefined).outward]);
    if (field === 'name') plan.sets.push(['name_norm', normalizeName(next!)]);
    if (field === 'email') {
      plan.sets.push(['email_raw', next], ['verification_status', 'needs_review']);
    }
    if (field === 'website') {
      // URL PROVIDED MANUALLY → VERIFICATION REQUIRED: nigdy 'confirmed' tylko dlatego, że administrator wpisał adres.
      plan.sets.push(['website_status', next ? 'unknown' : 'not_found'], ['website_source_url', next ? `manual:${by}` : null], ['website_retrieved_at', null]);
    }
  }
  if (!plan.changes.length) throw new ManualEditError('NO_CHANGES', 'Brak zmian do zapisania');
  const emailChange = plan.changes.find((c) => c.field === 'email');
  const email = emailChange ? emailChange.new_value : current.email;
  const websiteChange = plan.changes.find((c) => c.field === 'website');
  if (websiteChange || plan.changes.some((c) => c.field === 'email')) {
    const website = websiteChange ? websiteChange.new_value : current.website;
    plan.sets.push(['domain', domainOf(email, website ?? undefined) ?? current.domain]);
  }
  return plan;
}

/**
 * Ochrona human override w enrichment: pole z ręczną poprawką nie jest nadpisywane automatycznie.
 * Zamiast zapisu – konflikt w historii (do przeglądu człowieka). Status strony ustawiony ręcznie (manual → do weryfikacji)
 * także zostaje bez zmian.
 */
export function respectManualOverrides(plan: ContactPlan, manual: ReadonlySet<string>, state: { website: string | null; email: string | null }): { plan: ContactPlan; keepWebsiteStatus: boolean; skipFacebook: boolean } {
  if (!manual.size) return { plan, keepWebsiteStatus: false, skipFacebook: false };
  const conflicts: ContactConflict[] = [...plan.conflicts];
  let { setWebsite, setDomain, setEmail } = plan;
  const websiteManual = manual.has('website');
  if (websiteManual) {
    if (setWebsite) conflicts.push({ field: 'website', existing: state.website ?? '(usunięta ręcznie)', incoming: setWebsite.website, sourceUrl: setWebsite.website });
    setWebsite = null;
    setDomain = null;
  }
  if (manual.has('email') && setEmail) {
    conflicts.push({ field: 'email', existing: state.email ?? '(ręcznie)', incoming: setEmail.email, sourceUrl: setEmail.sourcePageUrl });
    setEmail = null;
  }
  return { plan: { ...plan, setWebsite, setDomain, setEmail, conflicts }, keepWebsiteStatus: websiteManual, skipFacebook: manual.has('facebook_url') };
}

/** Pola z ręczną poprawką dla firmy (pusty zbiór, gdy migracja 025 nie jest zastosowana). */
export async function manualFieldsOf(db: pg.Pool | pg.PoolClient, companyId: string): Promise<Set<string>> {
  const exists = (await db.query<{ t: string | null }>(`SELECT to_regclass('company_manual_edits')::text AS t`)).rows[0]?.t != null;
  if (!exists) return new Set();
  const rows = (await db.query<{ field: string }>(`SELECT DISTINCT field FROM company_manual_edits WHERE company_id = $1 AND kind = 'edit'`, [companyId])).rows;
  return new Set(rows.map((r) => r.field));
}

const SELECT_CURRENT = `SELECT source_code, domain, name, company_number, email, phone, website, facebook_url, city, postcode, country_code::text AS country_code,
       to_jsonb(c)->>'trading_name' AS trading_name, to_jsonb(c)->>'instagram_url' AS instagram_url, to_jsonb(c)->>'address_line' AS address_line,
       to_jsonb(c)->>'contact_form_url' AS contact_form_url, to_jsonb(c)->>'preferred_contact' AS preferred_contact
  FROM companies c WHERE id = $1 FOR UPDATE`;

async function requireTable(client: pg.PoolClient): Promise<void> {
  const exists = (await client.query<{ t: string | null }>(`SELECT to_regclass('company_manual_edits')::text AS t`)).rows[0]?.t != null;
  if (!exists) throw new ManualEditError('MIGRATION_NOT_APPLIED', 'Zapis ręcznych poprawek wymaga migracji 025 (wstrzymanej do zgody właściciela).');
}

/** Zapis poprawki: jedna transakcja – UPDATE companies + wpisy w dzienniku + activity_log. */
export async function applyManualEdit(pool: pg.Pool, companyId: string, body: z.infer<typeof manualEditBody>, isFixture: (source: string | undefined) => boolean): Promise<ManualEditPlan['changes']> {
  const evidence = body.evidence?.trim() || null;
  if (evidence && evidence.length < 10) throw new ManualEditError('VALIDATION', 'Źródło / dowód: 10–300 znaków');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await requireTable(client);
    const row = (await client.query(SELECT_CURRENT, [companyId])).rows[0] as (Record<ManualField, string | null> & { source_code: string; domain: string | null }) | undefined;
    if (!row) throw new ManualEditError('NOT_FOUND', 'Nie znaleziono firmy w LINKARO');
    if (isFixture(row.source_code)) throw new ManualEditError('FIXTURE_READ_ONLY', 'Dane testowe są tylko do odczytu');
    const plan = planManualEdit(row, body.changes, body.expected, body.changed_by);
    const params: unknown[] = [companyId];
    const sets = plan.sets.map(([column, v]) => { params.push(v); return `${column} = $${params.length}`; });
    await client.query(`UPDATE companies SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`, params);
    for (const change of plan.changes) {
      await client.query(
        `INSERT INTO company_manual_edits (company_id, field, kind, old_value, new_value, evidence, changed_by) VALUES ($1, $2, 'edit', $3, $4, $5, $6)`,
        [companyId, change.field, change.old_value, change.new_value, evidence, body.changed_by],
      );
    }
    await client.query(`INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', 'company_manual_edit', $1, $2)`,
      [companyId, JSON.stringify({ by: body.changed_by, fields: plan.changes.map((c) => c.field), evidence: evidence !== null })]);
    await client.query('COMMIT');
    return plan.changes;
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { code?: string }).code === '23505') throw new ManualEditError('DUPLICATE', 'Inna firma ma już ten adres e-mail lub numer');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Weryfikacja przez człowieka z opisem dowodu. Dotyczy aktualnej wartości (inna wartość = 409).
 * Strona WWW → website_status 'confirmed'. E-mail NIE zmienia verification_status (bramka wysyłek zostaje w przeglądzie e-maili).
 */
export async function applyManualVerify(pool: pg.Pool, companyId: string, body: z.infer<typeof manualVerifyBody>, isFixture: (source: string | undefined) => boolean): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await requireTable(client);
    const row = (await client.query(SELECT_CURRENT, [companyId])).rows[0] as (Record<ManualField, string | null> & { source_code: string }) | undefined;
    if (!row) throw new ManualEditError('NOT_FOUND', 'Nie znaleziono firmy w LINKARO');
    if (isFixture(row.source_code)) throw new ManualEditError('FIXTURE_READ_ONLY', 'Dane testowe są tylko do odczytu');
    if ((row[body.field] ?? null) !== body.value) throw new ManualEditError('VALUE_CHANGED', 'Wartość w LINKARO jest inna niż weryfikowana. Odśwież kartę.');
    await client.query(
      `INSERT INTO company_manual_edits (company_id, field, kind, old_value, new_value, evidence, changed_by) VALUES ($1, $2, 'verify', NULL, $3, $4, $5)`,
      [companyId, body.field, body.value, body.evidence, body.changed_by],
    );
    if (body.field === 'website') {
      await client.query(`UPDATE companies SET website_status = 'confirmed', website_retrieved_at = now(), updated_at = now() WHERE id = $1`, [companyId]);
    }
    await client.query(`INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', 'company_manual_verify', $1, $2)`,
      [companyId, JSON.stringify({ by: body.changed_by, field: body.field })]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export const MANUAL_ERROR_STATUS: Record<ManualEditError['code'], number> = {
  VALIDATION: 422, NO_CHANGES: 422, STALE: 409, NOT_FOUND: 404, FIXTURE_READ_ONLY: 409, MIGRATION_NOT_APPLIED: 503, DUPLICATE: 409, VALUE_CHANGED: 409,
};
