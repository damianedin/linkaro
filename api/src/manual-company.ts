import type pg from 'pg';
import { z } from 'zod';
import type { CompanyInput } from './companies.js';
import { assessDuplicate, type CompanyFingerprint, type DuplicateVerdict } from './duplicate-score.js';
import { normalizeFacebookUrl } from './facebook.js';
import { domainOf, isFreeEmailDomain, normalizeEmail, normalizeName, normalizePostcode } from './normalize.js';

export const MANUAL_SOURCE_CODE = 'manual';

/** Pole opcjonalne: pusty ciąg jest traktowany jak brak wartości. */
const optionalText = (max: number) =>
  z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), z.string().trim().max(max).optional());

const optionalWebsite = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .max(200)
    .optional()
    .refine((value) => value === undefined || toHttpUrl(value) !== null, 'Nieprawidłowy adres strony WWW'),
);

const optionalEmail = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .max(200)
    .optional()
    .refine((value) => value === undefined || normalizeEmail(value) !== null, 'Nieprawidłowy adres e-mail'),
);

/** Strona FB: tylko adres strony na Facebooku (zapisywany kanonicznie). */
export const optionalFacebook = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .max(600)
    .optional()
    .refine((value) => value === undefined || normalizeFacebookUrl(value) !== null, 'Nieprawidłowy adres strony na Facebooku'),
);

const optionalCompanyNumber = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{6,8}$/, 'Numer Companies House: 6–8 znaków alfanumerycznych')
    .optional(),
);

/** Walidacja formularza „Dodaj firmę”. Jedynym wymaganym polem jest nazwa. */
export const manualCompanyBody = z.object({
  name: z.string().trim().min(1).max(200),
  website: optionalWebsite,
  email: optionalEmail,
  phone: optionalText(40),
  city: optionalText(100),
  postcode: optionalText(12),
  company_number: optionalCompanyNumber,
  facebook: optionalFacebook,
  industry: optionalText(100),
  notes: optionalText(2000),
  /** true = zapisz mimo wykrytych podobnych firm (decyzja administratora po podglądzie duplikatów). */
  confirm: z.boolean().default(false),
});

export type ManualCompanyBody = z.infer<typeof manualCompanyBody>;

/** Adres strony jako HTTP(S) URL z dodanym https, gdy brak schematu. Zwraca null dla nieprawidłowych adresów. */
export function toHttpUrl(raw: string): string | null {
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!url.hostname.includes('.')) return null;
    // „www.https//firma.pl” to sklejony schemat, nie adres.
    if (/\.https?$/i.test(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Mapuje zwalidowany formularz na wejście `insertCompany`. Firma zawsze trafia jako „do weryfikacji”. */
export function toCompanyInput(body: ManualCompanyBody, sourceRef: string): CompanyInput {
  return {
    sourceCode: MANUAL_SOURCE_CODE,
    sourceRef,
    name: body.name,
    emailRaw: body.email ?? null,
    website: body.website ? toHttpUrl(body.website) : null,
    facebookUrl: body.facebook ? normalizeFacebookUrl(body.facebook) : null,
    phone: body.phone ?? null,
    postcodeRaw: body.postcode ?? null,
    city: body.city ?? null,
    companyNumber: body.company_number ? body.company_number.toUpperCase() : null,
    industryLabel: body.industry ?? null,
    notes: body.notes ?? null,
    verificationStatus: 'needs_review',
  };
}

export type MatchReason = 'company_number' | 'email' | 'domain' | 'name_postcode' | 'similar_name';

export interface DuplicateMatch {
  id: string;
  name: string;
  city: string | null;
  company_number: string | null;
  email: string | null;
  website: string | null;
  source_code: string;
  status: string;
  match_reason: MatchReason;
  /** confirmed = ta sama firma (zapis zablokowany); probable = do sprawdzenia przez administratora. */
  verdict: Exclude<DuplicateVerdict, 'not_duplicate'>;
  /** Sygnały, które dały werdykt (np. company_number, email, domain, postcode_area, city, name). */
  reasons: string[];
  name_similarity: number;
}

interface CandidateRow {
  id: string;
  name: string;
  city: string | null;
  company_number: string | null;
  email: string | null;
  website: string | null;
  source_code: string;
  status: string;
  domain: string | null;
  postcode: string | null;
}

/** Ile wierszy z tego samego obszaru porównujemy nazwą. Baza jest mała; limit chroni przed kosztownym zapytaniem. */
const AREA_CANDIDATE_LIMIT = 200;

/**
 * Szuka firm, które mogą być tą samą spółką, w obu tabelach (`companies` i kolejce `companies_awaiting_contact`).
 * Kandydaci: ten sam numer CH, e-mail, domena (bez domen publicznych), ta sama nazwa z kodem pocztowym,
 * albo firma z tego samego obszaru pocztowego lub miasta (dla porównania podobieństwa nazw).
 * Każdy kandydat jest oceniany przez `assessDuplicate`; zostają tylko confirmed i probable. Tylko odczyt.
 */
export async function findManualDuplicates(db: pg.Pool | pg.PoolClient, body: ManualCompanyBody): Promise<DuplicateMatch[]> {
  const email = body.email ? normalizeEmail(body.email) : null;
  const website = body.website ? toHttpUrl(body.website) : null;
  const rawDomain = domainOf(email, website ?? undefined);
  const domain = rawDomain && !isFreeEmailDomain(rawDomain) ? rawDomain : null;
  const nameNorm = normalizeName(body.name);
  const { outward } = normalizePostcode(body.postcode ?? undefined);
  const companyNumber = body.company_number ? body.company_number.toUpperCase() : null;
  const city = body.city ? body.city.trim().toLowerCase() : null;

  const result = await db.query<CandidateRow>(
    `SELECT id, name, city, company_number, email, website, source_code, status, domain, postcode
       FROM (
         SELECT id, name, city, company_number, email, website, source_code, status, created_at, domain, name_norm, postcode, postcode_outward FROM companies
         UNION ALL
         SELECT id, name, city, company_number, email, website, source_code, status, created_at, domain, name_norm, postcode, postcode_outward FROM companies_awaiting_contact
       ) c
      WHERE ($1::text IS NOT NULL AND upper(company_number) = $1)
         OR ($2::text IS NOT NULL AND email = $2)
         OR ($3::text IS NOT NULL AND domain = $3)
         OR ($4::text IS NOT NULL AND $5::text IS NOT NULL AND name_norm = $4 AND postcode_outward = $5)
         OR ($5::text IS NOT NULL AND postcode_outward = $5)
         OR ($6::text IS NOT NULL AND lower(btrim(city)) = $6)
      ORDER BY (($1::text IS NOT NULL AND upper(company_number) = $1)
             OR ($2::text IS NOT NULL AND email = $2)
             OR ($3::text IS NOT NULL AND domain = $3)) DESC,
               created_at
      LIMIT ${AREA_CANDIDATE_LIMIT}`,
    [companyNumber, email, domain, nameNorm || null, outward, city],
  );

  const candidate: CompanyFingerprint = {
    name: body.name,
    companyNumber,
    email,
    domain,
    postcode: body.postcode ?? null,
    city: body.city ?? null,
  };
  const keys = { companyNumber, email, domain, nameNorm, outward };

  const matches: DuplicateMatch[] = [];
  for (const row of result.rows) {
    const rowDomain = row.domain ?? (row.website ? domainOf(null, row.website) : null);
    const assessment = assessDuplicate(candidate, {
      name: row.name,
      companyNumber: row.company_number,
      email: row.email,
      domain: rowDomain && !isFreeEmailDomain(rowDomain) ? rowDomain : null,
      postcode: row.postcode,
      city: row.city,
    });
    const exactReason = exactMatchReason(row, keys);
    // Twardy klucz (numer, e-mail, domena, nazwa+kod) zawsze wymaga co najmniej przeglądu, nawet gdy nazwy się różnią.
    const verdict = assessment.verdict === 'confirmed' ? 'confirmed' : assessment.verdict === 'probable' || exactReason ? 'probable' : null;
    if (!verdict) continue;
    matches.push({
      id: row.id,
      name: row.name,
      city: row.city,
      company_number: row.company_number,
      email: row.email,
      website: row.website,
      source_code: row.source_code,
      status: row.status,
      match_reason: exactReason ?? 'similar_name',
      verdict,
      reasons: assessment.reasons,
      name_similarity: Math.round(assessment.nameSimilarity * 100) / 100,
    });
  }
  // Najpierw pewne duplikaty, potem najbardziej podobne nazwy.
  return matches
    .sort((a, b) => (a.verdict === b.verdict ? b.name_similarity - a.name_similarity : a.verdict === 'confirmed' ? -1 : 1))
    .slice(0, 20);
}

function exactMatchReason(
  row: CandidateRow,
  keys: { companyNumber: string | null; email: string | null; domain: string | null; nameNorm: string; outward: string | null },
): MatchReason | null {
  if (keys.companyNumber && row.company_number?.toUpperCase() === keys.companyNumber) return 'company_number';
  if (keys.email && row.email === keys.email) return 'email';
  if (keys.domain && (row.domain === keys.domain || (row.website && domainOf(null, row.website) === keys.domain))) return 'domain';
  if (keys.nameNorm && keys.outward && normalizeName(row.name) === keys.nameNorm && normalizePostcode(row.postcode ?? undefined).outward === keys.outward) {
    return 'name_postcode';
  }
  return null;
}
