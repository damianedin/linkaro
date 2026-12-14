import { z } from 'zod';
import { normalizeFacebookUrl } from './facebook.js';
import { toHttpUrl } from './manual-company.js';
import { domainOf, normalizeEmail, normalizeName, normalizePostcode } from './normalize.js';

/** Pusty ciąg oznacza brak wartości (null); pole musi być jednak obecne w zapytaniu. */
const nullableText = (max: number) =>
  z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? null : value), z.string().trim().max(max).nullable());

const nullableEmail = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .max(200)
    .nullable()
    .refine((value) => value === null || normalizeEmail(value) !== null, 'Nieprawidłowy adres e-mail'),
);

const nullableWebsite = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .max(200)
    .nullable(),
);

/** Sprawdzamy tylko NOWY adres: stary, błędny wpis nie może blokować edycji całego rekordu. */
export function websiteRejected(next: string | null, stored: string | null): boolean {
  return next !== null && next !== stored && toHttpUrl(next) === null;
}

const nullableFacebook = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .max(600)
    .nullable()
    .refine((value) => value === null || normalizeFacebookUrl(value) !== null, 'Nieprawidłowy adres strony na Facebooku'),
);

const nullableCompanyNumber = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{6,8}$/, 'Numer Companies House: 6–8 znaków alfanumerycznych')
    .nullable(),
);

/** Dane edytowalne z karty firmy. Każde pole musi być przesłane (pusty ciąg = usuń wartość). */
export const companyUpdateBody = z.object({
  name: z.string().trim().min(1).max(200),
  email: nullableEmail,
  website: nullableWebsite,
  city: nullableText(100),
  postcode: nullableText(12),
  company_number: nullableCompanyNumber,
  /** Strona FB: brak pola = bez zmian (starsze formularze), pusty ciąg = usuń. */
  facebook_url: nullableFacebook.optional(),
});

export type CompanyUpdateBody = z.infer<typeof companyUpdateBody>;

export interface CompanyUpdateValues {
  name: string;
  nameNorm: string;
  email: string | null;
  emailRaw: string | null;
  domain: string | null;
  website: string | null;
  postcode: string | null;
  postcodeOutward: string | null;
  city: string | null;
  companyNumber: string | null;
  /** undefined = pole nieprzesłane, wartość w bazie bez zmian. */
  facebookUrl: string | null | undefined;
}

/** Normalizuje dane z formularza tak samo jak przy dodawaniu firmy. */
export function toCompanyUpdateValues(body: CompanyUpdateBody): CompanyUpdateValues {
  const email = body.email === null ? null : normalizeEmail(body.email);
  const website = body.website === null ? null : (toHttpUrl(body.website) ?? body.website);
  const { postcode, outward } = normalizePostcode(body.postcode ?? undefined);
  return {
    name: body.name,
    nameNorm: normalizeName(body.name),
    email,
    emailRaw: body.email,
    domain: domainOf(email, website ?? undefined),
    website,
    postcode,
    postcodeOutward: outward,
    city: body.city,
    companyNumber: body.company_number === null ? null : body.company_number.toUpperCase(),
    facebookUrl: body.facebook_url === undefined ? undefined : body.facebook_url === null ? null : normalizeFacebookUrl(body.facebook_url),
  };
}
