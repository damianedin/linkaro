import { normalizeName } from './normalize.js';

/**
 * Ocena prawdopodobieństwa, że dwie pozycje opisują tę samą firmę. Czysta funkcja bez bazy i bez modeli:
 * deterministyczna, testowalna i tania. Model AI może być dodatkowym sygnałem, ale nie zastępuje tych reguł.
 *
 * Werdykty:
 *  - confirmed: pewny duplikat (ten sam numer Companies House, albo ten sam e-mail i podobna nazwa). Nie dodawać.
 *  - probable: prawdopodobny duplikat (podobna nazwa plus wspólny sygnał: domena, kod pocztowy lub miasto). Do weryfikacji.
 *  - not_duplicate: brak podstaw do uznania za duplikat. Można dodać.
 */

export interface CompanyFingerprint {
  name: string;
  companyNumber?: string | null;
  email?: string | null;
  domain?: string | null;
  postcode?: string | null;
  city?: string | null;
}

export type DuplicateVerdict = 'confirmed' | 'probable' | 'not_duplicate';

export interface DuplicateAssessment {
  verdict: DuplicateVerdict;
  nameSimilarity: number;
  reasons: string[];
}

/** Słowa bez znaczenia tożsamościowego, usuwane z nazwy przed porównaniem. */
const NOISE_TOKENS = new Set(['the', 'and', 'of', 'uk', 'group', 'holdings', 'services', 'company', 'co']);

function tokensOf(name: string): string[] {
  return normalizeName(name)
    .split(' ')
    .filter((token) => token.length > 0 && !NOISE_TOKENS.has(token));
}

/** Podobieństwo Dice na tokenach (0..1). Odporne na kolejność słów i dodatkowe człony. */
export function nameSimilarity(a: string, b: string): number {
  const left = tokensOf(a);
  const right = tokensOf(b);
  if (left.length === 0 || right.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of left) counts.set(token, (counts.get(token) ?? 0) + 1);
  let overlap = 0;
  for (const token of right) {
    const remaining = counts.get(token) ?? 0;
    if (remaining > 0) {
      overlap += 1;
      counts.set(token, remaining - 1);
    }
  }
  return (2 * overlap) / (left.length + right.length);
}

function normalizeNumber(value: string | null | undefined): string | null {
  const trimmed = value?.replace(/\s+/g, '').toUpperCase() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeEmailValue(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

/** Kod pocztowy bez części lokalnej (outward code, np. „IV12”). Część lokalna to zawsze 3 ostatnie znaki. */
function postcodeArea(value: string | null | undefined): string | null {
  const compact = value?.replace(/\s+/g, '').toUpperCase() ?? '';
  return compact.length > 3 ? compact.slice(0, -3) : null;
}

const CONFIRM_NAME_THRESHOLD = 0.8;
const PROBABLE_NAME_THRESHOLD = 0.85;

export function assessDuplicate(candidate: CompanyFingerprint, existing: CompanyFingerprint): DuplicateAssessment {
  const similarity = nameSimilarity(candidate.name, existing.name);
  const reasons: string[] = [];

  const numberA = normalizeNumber(candidate.companyNumber);
  const numberB = normalizeNumber(existing.companyNumber);
  if (numberA && numberB && numberA === numberB) {
    reasons.push('company_number');
    return { verdict: 'confirmed', nameSimilarity: similarity, reasons };
  }

  const emailA = normalizeEmailValue(candidate.email);
  const emailB = normalizeEmailValue(existing.email);
  const sameEmail = emailA !== null && emailA === emailB;
  if (sameEmail && similarity >= CONFIRM_NAME_THRESHOLD) {
    reasons.push('email', 'name');
    return { verdict: 'confirmed', nameSimilarity: similarity, reasons };
  }

  const sameDomain = candidate.domain != null && existing.domain != null && candidate.domain.toLowerCase() === existing.domain.toLowerCase();
  if (sameDomain) reasons.push('domain');
  if (sameEmail) reasons.push('email');

  const areaA = postcodeArea(candidate.postcode);
  const areaB = postcodeArea(existing.postcode);
  const sameArea = areaA !== null && areaA === areaB;
  if (sameArea) reasons.push('postcode_area');

  const cityA = candidate.city?.trim().toLowerCase() ?? '';
  const cityB = existing.city?.trim().toLowerCase() ?? '';
  const sameCity = cityA.length > 0 && cityA === cityB;
  if (sameCity) reasons.push('city');

  // Ten sam e-mail przy innej nazwie to sygnał do sprawdzenia (np. wspólna skrzynka), nie dowód tożsamości.
  if (sameEmail || (similarity >= PROBABLE_NAME_THRESHOLD && (sameDomain || sameArea || sameCity))) {
    reasons.push('name');
    return { verdict: 'probable', nameSimilarity: similarity, reasons };
  }
  if (sameDomain && similarity >= CONFIRM_NAME_THRESHOLD) {
    reasons.push('name');
    return { verdict: 'probable', nameSimilarity: similarity, reasons };
  }

  return { verdict: 'not_duplicate', nameSimilarity: similarity, reasons };
}
