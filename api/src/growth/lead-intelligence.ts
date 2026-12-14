import type { PresenceClass, WebsiteFinding } from './presence.js';
import type { WebsiteSignals } from './website-signals.js';

/**
 * Growth v2 – Lead Intelligence: czy firma jest POTENCJALNYM KLIENTEM LINKARO/Tidyrow i z jakim problemem.
 *
 * Wynik to wstępna kwalifikacja PRZED audytem: tidyrow_lead_score (0–100, im wyżej tym większa szansa/potrzeba),
 * powody, rekomendowana usługa i pakiet oraz „cena od”. Ostateczną wycenę daje Pricing Engine Tidyrow po audycie.
 * Cena nie wynika z samych punktów: pakiet = max(pasmo jakości strony, zakres prac z powodów).
 * Każdy wynik wymaga akceptacji człowieka; moduł nie kontaktuje się z nikim.
 */

export const LEAD_REASONS = [
  'NO_WEBSITE',
  'WEBSITE_NOT_FOUND',
  'FACEBOOK_ONLY',
  'WEAK_WEBSITE',
  'SLOW_WEBSITE',
  'NO_ANALYTICS',
  'POOR_SEO',
  'NO_LEAD_CAPTURE',
  'NO_BOOKING',
  'MOBILE_PROBLEM',
] as const;
export type LeadReason = (typeof LEAD_REASONS)[number];

export type RecommendedService =
  | 'new_website'
  | 'website_rebuild'
  | 'speed_optimisation'
  | 'local_seo'
  | 'lead_capture'
  | 'online_booking'
  | 'tracking_setup'
  | 'care_plan';

/** Nowa strona: publiczna cena startowa tidyrow.co.uk (lustro tidyrow-audit/src/pricing/public-policy.ts). */
export const NEW_SITE_PACKAGE = { id: 'website', priceFromGbp: 550 } as const;

/** Pakiety Tidyrow – lustro `tidyrow-audit/src/pricing/engine.ts` (PACKAGES); zgodność sprawdza test. */
export const TIDYROW_PACKAGES = [
  { id: 'protect', name: 'Protect', minScore: 85, priceFromGbp: 249 },
  { id: 'optimise', name: 'Optimise', minScore: 70, priceFromGbp: 495 },
  { id: 'growth', name: 'Growth', minScore: 55, priceFromGbp: 795 },
  { id: 'rebuild', name: 'Rebuild', minScore: 40, priceFromGbp: 995 },
  { id: 'rescue', name: 'Rescue', minScore: 0, priceFromGbp: 1495 },
] as const;
export type PackageId = (typeof TIDYROW_PACKAGES)[number]['id'] | 'website';

interface ReasonRule {
  /** Udział w tidyrow_lead_score (szansa sprzedaży). */
  weight: number;
  /** Ubytek jakości strony (0–100), z którego wynika pasmo pakietu. */
  healthPenalty: number;
  /** Koszt zakresu prac (GBP) – ta sama skala co AREA_WORK_GBP w Tidyrow. */
  workGbp: number;
  service: RecommendedService;
}

const RULES: Readonly<Record<LeadReason, ReasonRule>> = {
  NO_WEBSITE: { weight: 60, healthPenalty: 100, workGbp: 1495, service: 'new_website' },
  // Wyszukiwanie nie znalazło strony, ale brak nie jest potwierdzony: sygnał słabszy niż NO_WEBSITE, ocena jakości nieznana.
  WEBSITE_NOT_FOUND: { weight: 45, healthPenalty: 0, workGbp: 1495, service: 'new_website' },
  FACEBOOK_ONLY: { weight: 70, healthPenalty: 100, workGbp: 1495, service: 'new_website' },
  WEAK_WEBSITE: { weight: 35, healthPenalty: 45, workGbp: 300, service: 'website_rebuild' },
  MOBILE_PROBLEM: { weight: 20, healthPenalty: 20, workGbp: 300, service: 'website_rebuild' },
  SLOW_WEBSITE: { weight: 15, healthPenalty: 15, workGbp: 350, service: 'speed_optimisation' },
  POOR_SEO: { weight: 15, healthPenalty: 15, workGbp: 300, service: 'local_seo' },
  NO_LEAD_CAPTURE: { weight: 15, healthPenalty: 10, workGbp: 150, service: 'lead_capture' },
  NO_BOOKING: { weight: 10, healthPenalty: 5, workGbp: 250, service: 'online_booking' },
  NO_ANALYTICS: { weight: 10, healthPenalty: 5, workGbp: 100, service: 'tracking_setup' },
};

/** Branże, w których rezerwacja online jest oczekiwana (SIC 2007, prefiksy). */
const BOOKING_SIC = ['9602', '9604', '8690', '8621', '8622', '8623', '5610', '5510', '9313', '7500', '4520', '8551'];
export const SLOW_RESPONSE_MS = 3000;

export interface LeadInput {
  presence: PresenceClass | null;
  website: WebsiteSignals | null;
  /** Wynik źródeł dla strony (B3); bez niego ocena tylko z klasy obecności. */
  websiteFinding?: WebsiteFinding;
  sicCodes?: readonly string[];
  /** Firma aktywna w CH (nieaktywna = nie jest klientem). */
  active?: boolean;
}

export interface LeadAssessment {
  tidyrow_lead_score: number;
  lead_reasons: LeadReason[];
  recommended_service: RecommendedService;
  recommended_package: PackageId;
  estimated_price_from: number;
  human_approval_required: true;
  /** Czy firma kwalifikuje się jako potencjalny klient (do przeglądu człowieka). */
  qualified: boolean;
  /** Ocena przed audytem (np. brak danych o stronie) – wymaga audytu Tidyrow przed ofertą. */
  basis: 'presence_only' | 'homepage_signals';
  website_health: number | null;
}

export function needsBooking(sicCodes: readonly string[] | undefined): boolean {
  return (sicCodes ?? []).some((code) => BOOKING_SIC.some((prefix) => code.startsWith(prefix)));
}

export function leadReasons(input: LeadInput): LeadReason[] {
  const reasons: LeadReason[] = [];
  if (input.presence === 'facebook_only') return ['FACEBOOK_ONLY'];
  if (input.presence === 'none' || input.websiteFinding === 'NO_WEBSITE_CONFIRMED') return ['NO_WEBSITE'];
  if (input.presence === null && input.websiteFinding === 'WEBSITE_NOT_FOUND') return ['WEBSITE_NOT_FOUND'];
  const site = input.website;
  if (!site) return reasons;
  if (!site.reachable) return ['NO_WEBSITE'];
  if (site.thin || site.staleYear !== null || !site.https) reasons.push('WEAK_WEBSITE');
  if (!site.mobileViewport) reasons.push('MOBILE_PROBLEM');
  if (site.responseMs !== null && site.responseMs > SLOW_RESPONSE_MS) reasons.push('SLOW_WEBSITE');
  if (site.analytics.length === 0) reasons.push('NO_ANALYTICS');
  if (!site.seo.title || !site.seo.metaDescription || !site.seo.h1 || site.seo.titleLength > 70) reasons.push('POOR_SEO');
  if (!site.leadCapture) reasons.push('NO_LEAD_CAPTURE');
  if (needsBooking(input.sicCodes) && site.booking.length === 0) reasons.push('NO_BOOKING');
  return reasons;
}

const roundUp5 = (value: number) => Math.ceil(value / 5) * 5;

export function packageForHealth(health: number): (typeof TIDYROW_PACKAGES)[number] {
  const clamped = Math.max(0, Math.min(100, Math.round(health)));
  return TIDYROW_PACKAGES.find((pkg) => clamped >= pkg.minScore)!;
}

export function assessLead(input: LeadInput): LeadAssessment {
  const reasons = leadReasons(input);
  const basis = input.website ? 'homepage_signals' : 'presence_only';
  const health = reasons.includes('NO_WEBSITE') || reasons.includes('FACEBOOK_ONLY')
    ? 0
    : input.website ? Math.max(0, 100 - reasons.reduce((sum, reason) => sum + RULES[reason].healthPenalty, 0)) : null;

  const top = [...reasons].sort((a, b) => RULES[b].weight - RULES[a].weight)[0];
  const newSite = !input.website && top !== undefined && RULES[top].service === 'new_website';
  const byHealth = health === null ? TIDYROW_PACKAGES[0] : packageForHealth(health);
  const scope = reasons.reduce((sum, reason) => sum + RULES[reason].workGbp, 0);
  // Pakiet = droższy z: pasma jakości strony i najmniejszego pakietu pokrywającego zakres prac.
  // TIDYROW_PACKAGES jest uporządkowane rosnąco po cenie → pierwszy pakiet pokrywający zakres jest najmniejszy.
  const byScope = TIDYROW_PACKAGES.find((pkg) => pkg.priceFromGbp >= scope) ?? TIDYROW_PACKAGES[4];
  const pkg = byScope.priceFromGbp > byHealth.priceFromGbp ? byScope : byHealth;

  const score = input.active === false ? 0 : Math.min(100, reasons.reduce((sum, reason) => sum + RULES[reason].weight, 0));
  return {
    tidyrow_lead_score: score,
    lead_reasons: reasons,
    recommended_service: top ? RULES[top].service : 'care_plan',
    // Firma bez strony = NEW WEBSITE OPPORTUNITY: publiczna cena startowa, nie pakiet naprawy.
    recommended_package: newSite ? NEW_SITE_PACKAGE.id : pkg.id,
    estimated_price_from: newSite ? NEW_SITE_PACKAGE.priceFromGbp : Math.max(pkg.priceFromGbp, roundUp5(scope)),
    human_approval_required: true,
    qualified: input.active !== false && score >= 40,
    basis,
    website_health: health,
  };
}
