import { normalizeName } from '../normalize.js';

/**
 * Growth v2: warianty nazwy firmy do dopasowania strony i domeny.
 *
 *  - full:     pełna nazwa bez form prawnych i interpunkcji („Sample Person Two co”, „Example and Hall”),
 *  - variants: zapisy równoważne („Example Hall” dla „Reiach & Hall”, „Sample Person Two” dla „Sample Person Two & Co”),
 *  - core:     rdzeń bez słów branżowych („Example Raines” z „Example Raines Architects Studios”),
 *  - acronym:  inicjały („gras”) – WYŁĄCZNIE sygnał pomocniczy, nigdy samodzielny dowód tożsamości.
 */

/** Słowa opisujące branżę lub formę działalności: bez nich zostaje rdzeń nazwy. */
const GENERIC_WORDS = new Set([
  'architects', 'architect', 'architecture', 'architectural', 'studio', 'studios', 'services', 'service', 'consulting',
  'consultants', 'consultancy', 'solutions', 'group', 'holdings', 'holding', 'uk', 'the', 'practice', 'partnership',
  'partners', 'associates', 'company', 'design', 'designs', 'surveying', 'surveyors', 'accountants', 'accountancy',
  'dental', 'care', 'clinic', 'international', 'scotland', 'scottish', 'edinburgh', 'glasgow', 'ltd', 'limited',
]);
const LINK_WORDS = new Set(['and', 'the', 'of', 'co', 'company']);

export interface NameVariants {
  full: string;
  variants: string[];
  core: string;
  acronym: string | null;
  /** Etykiety domen zgodne z nazwą (bez kropek i myślników): „Sample Person Two”, „Example and Hall”, „Example Raines”. */
  domainLabels: string[];
  /** Tokeny nazwy (do oceny, czy dyrektor nosi nazwisko z nazwy firmy). */
  tokens: string[];
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

export function nameVariants(companyName: string): NameVariants {
  const full = normalizeName(companyName);
  const tokens = full.split(' ').filter((token) => token.length > 0);

  const withoutTrailingCo = tokens.at(-1) === 'co' ? tokens.slice(0, tokens.at(-2) === 'and' ? -2 : -1) : tokens;
  const withoutAnd = tokens.filter((token) => token !== 'and');
  const withoutAndCo = withoutTrailingCo.filter((token) => token !== 'and');
  const variants = unique([full, withoutTrailingCo.join(' '), withoutAnd.join(' '), withoutAndCo.join(' ')]).filter(
    (variant) => variant !== full && variant.split(' ').length >= 2,
  );

  const coreTokens = tokens.filter((token) => !GENERIC_WORDS.has(token) && !LINK_WORDS.has(token));
  const core = coreTokens.join(' ');

  const initialsSource = tokens.filter((token) => !LINK_WORDS.has(token));
  const acronym = initialsSource.length >= 3 ? initialsSource.map((token) => token[0]).join('') : null;

  const domainLabels = unique([full, ...variants, coreTokens.length >= 2 || core.length >= 6 ? core : ''].map((value) => value.replace(/ /g, '')));

  return { full, variants: unique([full, ...variants]), core, acronym, domainLabels, tokens };
}

/** Etykieta domeny bez www i końcówki (qras.co → gras, Sample Person Two.co.uk → Sample Person Two). */
export function domainLabel(host: string): string {
  const lower = host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  const parts = lower.split('.');
  const secondLevel = new Set(['co', 'org', 'ac', 'gov', 'ltd', 'plc', 'me', 'net', 'sch']);
  let labelIndex = parts.length - 2;
  if (parts.length >= 3 && secondLevel.has(parts[parts.length - 2] ?? '')) labelIndex = parts.length - 3;
  return (parts[Math.max(0, labelIndex)] ?? '').replace(/[^a-z0-9]/g, '');
}

export type DomainNameMatch = 'name' | 'acronym' | null;

/** Czy domena odpowiada nazwie (pełna/wariant/rdzeń) albo tylko akronimowi (sygnał pomocniczy). */
export function matchDomainToName(host: string, variants: NameVariants): DomainNameMatch {
  const label = domainLabel(host);
  if (label.length < 3) return null;
  if (variants.domainLabels.some((candidate) => candidate.length >= 4 && (label === candidate || label.startsWith(candidate)))) return 'name';
  if (variants.acronym && label === variants.acronym) return 'acronym';
  return null;
}

const SAFE_TLDS = ['co.uk', 'com', 'uk', 'scot'] as const;
const ACRONYM_TLDS = ['co.uk', 'com', 'co'] as const;

/**
 * Bezpieczne warianty domen z nazwy (bez wyszukiwarki). Każdy wymaga sprawdzenia DNS i potwierdzenia na stronie.
 * Akronim tylko dla ≥ 3 liter i z wąską listą domen; nigdy nie potwierdza firmy sam z siebie.
 */
export function domainCandidates(companyName: string, maxHosts = 16): string[] {
  const variants = nameVariants(companyName);
  const hosts: string[] = [];
  for (const label of variants.domainLabels) {
    if (label.length < 4 || label.length > 50) continue;
    for (const tld of SAFE_TLDS) hosts.push(`${label}.${tld}`);
  }
  const hyphenated = variants.full.split(' ').length > 1 ? variants.full.replace(/ /g, '-') : '';
  if (hyphenated.length >= 5 && hyphenated.length <= 50) for (const tld of ['co.uk', 'com']) hosts.push(`${hyphenated}.${tld}`);
  if (variants.acronym && variants.acronym.length >= 3) for (const tld of ACRONYM_TLDS) hosts.push(`${variants.acronym}.${tld}`);
  return unique(hosts).filter((host) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)).slice(0, maxHosts);
}
