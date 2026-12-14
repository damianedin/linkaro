import { normalizeName } from '../normalize.js';
import { pageText, isBlockedSiteHost } from '../enrichment/website-match.js';
import { normalizeChNumber, scanChNumber } from './company-number.js';
import { matchDomainToName, nameVariants, type NameVariants } from './name-variants.js';

/**
 * Growth v2: punktowa ocena, czy strona należy do firmy. Zamiast TRUE/FALSE zwraca kategorię i listę sygnałów.
 *
 * Kategorie:
 *  - CONFIRMED – automatycznie wolno uznać stronę za oficjalną. Wymaga mocnej nazwy (pełna lub równoważna)
 *                ORAZ dowodu twardego (numer CH w bezpiecznym wariancie albo ≥ 2 niezależnych dyrektorów CH
 *                razem z adresem lub kodem pocztowym siedziby) ORAZ wyniku ≥ 70 (≥ 85 dla domen zgadywanych)
 *                i braku sprzecznego numeru innej spółki.
 *  - PROBABLE  – prawdopodobnie ta firma; decyzję podejmuje człowiek (kolejka przeglądu).
 *  - REVIEW    – słabe sygnały; zapisujemy dowody, nie wykorzystujemy automatycznie.
 *  - REJECT    – domena zaparkowana, katalog/portal, brak sygnałów albo strona innej firmy.
 *
 * Akronim (QRAS) i nazwisko dyrektora, które jest częścią nazwy firmy (Sample Person Two), są tylko sygnałami pomocniczymi.
 */

// v2.3 (10.12.2026): kod pocztowy jako cały token, e-mail tylko w dokładnej domenie; v2.2 bez zmian scorera (podstrony).
export const SCORER_VERSION = 'growth-v2.3';

import type { FetchFailure } from '../enrichment/fetcher.js';

export type EvidenceCategory = 'CONFIRMED' | 'PROBABLE' | 'REVIEW' | 'REJECT';
export type FindingSource = 'known' | 'osm' | 'brave' | 'domain_guess' | 'manual' | 'future_meta';

export interface ScoringOfficer {
  /** Zapis z Companies House („SURNAME, Forenames”) albo „Forenames Surname”. */
  name: string;
}

export interface ScoringCompany {
  name: string;
  companyNumber?: string | null;
  postcode?: string | null;
  city?: string | null;
  /** Pierwsza linia adresu siedziby (np. „226 Queensferry Road”). */
  addressLine?: string | null;
  officers?: readonly ScoringOfficer[];
  /** Telefon z wiarygodnego źródła (claim, OSM). Nigdy z samej ocenianej strony. */
  phone?: string | null;
}

export interface ScoringPage {
  url: string;
  html: string;
}

export interface ScoringInput {
  company: ScoringCompany;
  domain: string;
  pages: readonly ScoringPage[];
  source: FindingSource;
}

export interface EvidenceSignal {
  code: string;
  points: number;
  hard?: boolean;
  detail?: string;
}

/** Rzeczywisty powód REJECT – ustawiany wyłącznie w gałęzi, która tę kategorię wybrała. */
export type RejectReason =
  | 'no_pages'
  | `fetch_${FetchFailure}`
  | `fetch_robots:${number}`
  | `fetch_status:${number}`
  | 'parked_domain'
  | 'blocked_host'
  | 'foreign_registration_number'
  | 'no_name_or_domain_match'
  | 'score_below_threshold';

export interface EvidenceResult {
  category: EvidenceCategory;
  score: number;
  signals: EvidenceSignal[];
  nameEvidence: 'full' | 'variant' | 'core' | 'acronym' | null;
  hardEvidence: string[];
  blockers: string[];
  rejectReason: RejectReason | null;
  version: string;
}

/** Odległość (znaki tekstu znormalizowanego), w której numer uznajemy za „obok nazwy”. */
export const NAME_NUMBER_WINDOW = 160;
const CONFIRMED_MIN = 70;
const CONFIRMED_MIN_GUESSED = 85;
const PROBABLE_MIN = 40;
const REVIEW_MIN = 15;

const PARKED_PATTERNS = [
  /window\.location(?:\.href)?\s*=\s*["']\/lander["']/i,
  /this domain (?:name )?(?:is|may be) for sale/i,
  /buy this domain/i,
  /domain (?:is )?parked/i,
  /parked (?:free|domain)/i,
  /sedoparking|parkingcrew|bodis\.com|afternic|dan\.com\/buy-domain|hugedomains/i,
];

/** Strona-wydmuszka: przekierowanie „/lander”, oferta sprzedaży domeny lub parking. */
export function isParkedPage(html: string): boolean {
  if (PARKED_PATTERNS.some((pattern) => pattern.test(html))) return true;
  const text = pageText(html);
  return text.length < 40 && /<script/i.test(html) && /location/i.test(html);
}

function positionsOf(text: string, phrase: string): number[] {
  if (phrase.length === 0) return [];
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const positions: number[] = [];
  for (const match of text.matchAll(new RegExp(`(?:^| )${escaped}(?= |$)`, 'g'))) {
    positions.push((match.index ?? 0) + (match[0].startsWith(' ') ? 1 : 0));
  }
  return positions;
}

interface ParsedOfficer {
  forename: string;
  surname: string;
  dependent: boolean;
}

/** „Example Raines, Gunnar Ralph” → { forename: gunnar, surname: Example Raines }. */
export function parseOfficer(raw: string, variants: NameVariants): ParsedOfficer | null {
  let forenames: string;
  let surname: string;
  if (raw.includes(',')) {
    const [last, first] = raw.split(',', 2);
    surname = normalizeName(last ?? '');
    forenames = normalizeName(first ?? '');
  } else {
    const parts = normalizeName(raw).split(' ');
    surname = parts.pop() ?? '';
    forenames = parts.join(' ');
  }
  const forename = forenames.split(' ').find((token) => token.length >= 2 && !['mr', 'mrs', 'ms', 'dr', 'sir'].includes(token)) ?? '';
  if (forename.length < 2 || surname.length < 2) return null;
  const nameTokens = new Set(variants.tokens);
  const dependent = surname.split(' ').some((token) => nameTokens.has(token));
  return { forename, surname, dependent };
}

/**
 * Kod pocztowy jako CAŁY token (część zewnętrzna + opcjonalna spacja + część wewnętrzna).
 * Bez granic „G1 1AA” pasowałby do „SG1 1AA”, a „E1 6AN” do „SE1 6AN” (inne miasta).
 */
export function postcodePattern(raw: string | null | undefined): RegExp | null {
  const compact = (raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!/^[a-z]{1,2}[0-9][a-z0-9]?[0-9][a-z]{2}$/.test(compact)) return null;
  const outward = compact.slice(0, -3);
  const inward = compact.slice(-3);
  return new RegExp(`(?:^|[^a-z0-9])${outward} ?${inward}(?![a-z0-9])`);
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

export function scoreEvidence(input: ScoringInput): EvidenceResult {
  const signals: EvidenceSignal[] = [];
  const blockers: string[] = [];
  const add = (signal: EvidenceSignal) => signals.push(signal);

  const domain = input.domain.toLowerCase().replace(/^www\./, '');
  if (isBlockedSiteHost(domain)) blockers.push('blocked_host');
  if (input.pages.length === 0) blockers.push('no_pages');
  if (input.pages.some((page) => isParkedPage(page.html))) blockers.push('parked_domain');

  const variants = nameVariants(input.company.name);
  const texts = input.pages.map((page) => pageText(page.html));
  const combined = texts.join(' \n ');

  // 1. Nazwa (bierzemy najsilniejszy wariant obecny na którejkolwiek podstronie).
  let nameEvidence: EvidenceResult['nameEvidence'] = null;
  if (variants.full.length >= 3 && positionsOf(combined, variants.full).length > 0) {
    nameEvidence = 'full';
    add({ code: 'name_full', points: 20 });
  } else if (variants.variants.some((variant) => variant !== variants.full && positionsOf(combined, variant).length > 0)) {
    nameEvidence = 'variant';
    add({ code: 'name_variant', points: 15 });
  } else if (variants.core.split(' ').length >= 2 && positionsOf(combined, variants.core).length > 0) {
    nameEvidence = 'core';
    add({ code: 'name_core', points: 10 });
  }
  const acronymOnPage = variants.acronym !== null && positionsOf(combined, variants.acronym).length > 0;
  if (acronymOnPage) {
    nameEvidence ??= 'acronym';
    add({ code: 'acronym_on_page', points: 3, detail: variants.acronym ?? undefined });
  }

  // 2. Numer Companies House (warianty bezpieczne; obok nazwy liczony na tej samej podstronie).
  const number = normalizeChNumber(input.company.companyNumber ?? null);
  let numberHard = false;
  let foreign: string[] = [];
  if (number) {
    let best: { kind: string; near: boolean } | null = null;
    for (const text of texts) {
      const scan = scanChNumber(text, number);
      foreign.push(...scan.foreignNumbers);
      const namePositions = [
        ...positionsOf(text, variants.full),
        ...variants.variants.flatMap((variant) => positionsOf(text, variant)),
        ...(variants.acronym ? positionsOf(text, variants.acronym) : []),
      ];
      for (const occurrence of scan.occurrences) {
        const near = namePositions.some((position) => Math.abs(position - occurrence.position) <= NAME_NUMBER_WINDOW);
        const rank = (kind: string, isNear: boolean) => (kind === 'bare_context' ? 0 : 2) + (isNear ? 1 : 0);
        if (!best || rank(occurrence.kind, near) > rank(best.kind, best.near)) best = { kind: occurrence.kind, near };
      }
    }
    foreign = [...new Set(foreign)];
    if (best) {
      if (best.kind === 'bare_context') {
        add({ code: 'ch_number_unqualified', points: 20, detail: number.significant });
      } else {
        numberHard = true;
        add({ code: best.kind === 'prefixed' ? 'ch_number' : 'ch_number_bare_registered', points: 45, hard: true, detail: number.canonical });
        if (best.near) add({ code: 'ch_number_near_name', points: 15 });
      }
    } else if (foreign.length > 0) {
      blockers.push('foreign_registration_number');
      add({ code: 'foreign_registration_number', points: -40, detail: foreign.slice(0, 3).join(',') });
    }
  }

  // 3. Adres, kod pocztowy, miasto.
  const postcodeOnPage = postcodePattern(input.company.postcode)?.test(combined) ?? false;
  if (postcodeOnPage) add({ code: 'postcode_full', points: 15 });
  const addressLine = normalizeName(input.company.addressLine ?? '');
  const addressOnPage = addressLine.split(' ').length >= 2 && positionsOf(combined, addressLine).length > 0;
  if (addressOnPage) add({ code: 'address_line', points: 15 });
  const city = normalizeName(input.company.city?.split(',')[0] ?? '');
  if (city.length >= 3 && positionsOf(combined, city).length > 0) add({ code: 'city', points: 2 });

  // 4. Dyrektorzy / osoby z Companies House.
  let independentOfficers = 0;
  let dependentOfficers = 0;
  for (const raw of input.company.officers ?? []) {
    const officer = parseOfficer(raw.name, variants);
    if (!officer) continue;
    if (positionsOf(combined, `${officer.forename} ${officer.surname}`).length === 0) continue;
    if (officer.dependent) dependentOfficers += 1;
    else independentOfficers += 1;
  }
  if (independentOfficers > 0) add({ code: 'officers_independent', points: Math.min(30, independentOfficers * 15), detail: String(independentOfficers) });
  if (dependentOfficers > 0) add({ code: 'officer_in_company_name', points: 5, detail: String(dependentOfficers) });
  const officersHard = independentOfficers >= 2 && (postcodeOnPage || addressOnPage) && nameEvidence === 'full';
  if (officersHard) add({ code: 'officers_and_address', points: 0, hard: true });

  // 5. Kontakt w domenie strony, telefon z wiarygodnego źródła.
  const domainEscaped = domain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Koniec domeny: nie kolejny znak nazwy ani dalszy człon (user51@vexmir.fictional nie jest adresem w qras.co); kropka na końcu zdania tak.
  const emailOnDomain = input.pages.some((page) => new RegExp(`[a-z0-9._%+-]+@(?:www\\.)?${domainEscaped}(?![a-z0-9-]|\\.[a-z0-9])`, 'i').test(page.html));
  if (emailOnDomain) add({ code: 'email_on_domain', points: 5 });
  const phone = digitsOnly(input.company.phone ?? '');
  if (phone.length >= 10 && input.pages.some((page) => digitsOnly(page.html).includes(phone.slice(-10)))) add({ code: 'phone', points: 10 });

  // 6. Domena a nazwa.
  const domainMatch = matchDomainToName(domain, variants);
  if (domainMatch === 'name') add({ code: 'domain_matches_name', points: 5 });
  if (domainMatch === 'acronym') add({ code: 'domain_matches_acronym', points: 3 });

  const score = signals.reduce((sum, signal) => sum + signal.points, 0);
  const hardEvidence = signals.filter((signal) => signal.hard).map((signal) => signal.code);
  const strongName = nameEvidence === 'full' || nameEvidence === 'variant';
  const conflict = blockers.includes('foreign_registration_number');
  const confirmedMin = input.source === 'domain_guess' ? CONFIRMED_MIN_GUESSED : CONFIRMED_MIN;

  let category: EvidenceCategory;
  let rejectReason: RejectReason | null = null;
  const blockerReason = (['no_pages', 'parked_domain', 'blocked_host'] as const).find((code) => blockers.includes(code));
  if (blockerReason) {
    category = 'REJECT';
    rejectReason = blockerReason;
  } else if (strongName && (numberHard || officersHard) && score >= confirmedMin && !conflict) {
    category = 'CONFIRMED';
  } else if ((strongName || nameEvidence === 'core') && score >= PROBABLE_MIN && !conflict) {
    category = 'PROBABLE';
  } else if (score >= REVIEW_MIN && (nameEvidence !== null || domainMatch !== null)) {
    category = 'REVIEW';
  } else {
    category = 'REJECT';
    if (conflict) rejectReason = 'foreign_registration_number';
    else if (nameEvidence === null && domainMatch === null) rejectReason = 'no_name_or_domain_match';
    else rejectReason = 'score_below_threshold';
  }

  return { category, score, signals, nameEvidence, hardEvidence, blockers, rejectReason, version: SCORER_VERSION };
}
