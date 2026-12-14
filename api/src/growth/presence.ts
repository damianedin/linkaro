import type { EvidenceCategory } from './evidence-scorer.js';

/**
 * Growth v2 / P5: klasa obecności online (kolumna presence_class, migracja 018).
 *   website_facebook – potwierdzona strona WWW i dopasowany profil Facebook,
 *   website_only     – potwierdzona strona WWW, brak profilu (albo Meta niesprawdzone),
 *   facebook_only    – profil Facebook bez strony WWW → potencjalny lead Tidyrow (wykonanie strony),
 *   none             – brak obu (sprawdzono oba źródła).
 * null = za mało danych (np. strona tylko PROBABLE albo Meta wyłączone przy braku strony) – nie zgadujemy.
 */

export type PresenceClass = 'website_facebook' | 'website_only' | 'facebook_only' | 'none';

export interface PresenceInput {
  /** Najlepszy wynik strony WWW z resolvera. */
  website: EvidenceCategory | null;
  /** Wynik Meta: 'matched' / 'not_found' / 'unchecked' (adapter wyłączony lub błąd). */
  facebook: 'matched' | 'not_found' | 'unchecked';
}

export function classifyPresence(input: PresenceInput): PresenceClass | null {
  const hasWebsite = input.website === 'CONFIRMED';
  const noWebsite = input.website === null || input.website === 'REJECT';
  if (hasWebsite) return input.facebook === 'matched' ? 'website_facebook' : 'website_only';
  if (!noWebsite) return null; // PROBABLE / REVIEW: strona możliwa – najpierw decyzja człowieka
  if (input.facebook === 'matched') return 'facebook_only';
  if (input.facebook === 'not_found') return 'none';
  return null;
}

/** Czy klasa oznacza potencjalny lead Tidyrow (strona WWW do wykonania). Kontakt nadal wymaga akceptacji człowieka. */
export function isWebsiteLead(presence: PresenceClass | null): boolean {
  return presence === 'facebook_only';
}

/**
 * Growth v2 / B3: wynik źródeł osobno dla strony i Facebooka; klasa obecności dopiero z ich połączenia.
 *   WEBSITE_FOUND        – źródło podało stronę (potwierdzoną albo kandydata do weryfikacji),
 *   WEBSITE_NOT_FOUND    – wyszukiwanie nic nie znalazło; brak strony NIE jest potwierdzony (potencjalny lead, słabszy sygnał),
 *   NO_WEBSITE_CONFIRMED – brak strony z co najmniej dwóch niezależnych rodzajów dowodów,
 *   WEBSITE_NOT_CHECKED  – żadne źródło nie szukało strony (np. przebieg bez Brave).
 */
export type WebsiteFinding = 'WEBSITE_FOUND' | 'WEBSITE_NOT_FOUND' | 'NO_WEBSITE_CONFIRMED' | 'WEBSITE_NOT_CHECKED';
export type FacebookFinding = 'FACEBOOK_FOUND' | 'FACEBOOK_NOT_FOUND' | 'FACEBOOK_NOT_CHECKED';
/** Niezależne rodzaje dowodu braku strony: wyszukiwarka, wizytówka Places, strona FB bez linku do WWW. */
export type NoWebsiteEvidence = 'web_search' | 'places' | 'facebook_page';
export const NO_WEBSITE_MIN_EVIDENCE = 2;

export interface PresenceEvidence {
  websiteConfirmed: boolean;
  websiteCandidate: boolean;
  noWebsite: ReadonlySet<NoWebsiteEvidence>;
  facebookFound: boolean;
  facebookChecked: boolean;
}

export interface PresenceAssessment {
  website: WebsiteFinding;
  facebook: FacebookFinding;
  /** null = UNKNOWN. */
  presence: PresenceClass | null;
  potential_tidyrow_website_lead: boolean;
}

export function assessPresence(evidence: PresenceEvidence): PresenceAssessment {
  const website: WebsiteFinding = evidence.websiteConfirmed || evidence.websiteCandidate
    ? 'WEBSITE_FOUND'
    : evidence.noWebsite.size >= NO_WEBSITE_MIN_EVIDENCE ? 'NO_WEBSITE_CONFIRMED'
      : evidence.noWebsite.size > 0 ? 'WEBSITE_NOT_FOUND' : 'WEBSITE_NOT_CHECKED';
  const facebook: FacebookFinding = evidence.facebookFound ? 'FACEBOOK_FOUND' : evidence.facebookChecked ? 'FACEBOOK_NOT_FOUND' : 'FACEBOOK_NOT_CHECKED';
  // Tylko potwierdzony brak strony pozwala na klasy facebook_only / none; samo „nie znaleziono” = UNKNOWN.
  const presence = classifyPresence({
    website: evidence.websiteConfirmed ? 'CONFIRMED' : website === 'NO_WEBSITE_CONFIRMED' ? null : 'REVIEW',
    facebook: facebook === 'FACEBOOK_FOUND' ? 'matched' : facebook === 'FACEBOOK_NOT_FOUND' ? 'not_found' : 'unchecked',
  });
  return {
    website,
    facebook,
    presence,
    potential_tidyrow_website_lead: isWebsiteLead(presence) || website === 'WEBSITE_NOT_FOUND' || website === 'NO_WEBSITE_CONFIRMED',
  };
}

