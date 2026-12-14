type MxStatus = 'ok' | 'missing' | 'unknown';

/** Potwierdzona albo prawdopodobna strona firmy (wynik wyszukiwania oficjalnej strony). */
export interface PromotionSite {
  level: 'confirmed' | 'probable';
  domain: string;
}

/** Adres znaleziony na stronie firmy wraz z wynikiem sprawdzenia MX. */
export interface PromotionEmail {
  email: string;
  sourcePageUrl: string;
  kind: string;
  mxStatus: MxStatus;
}

export type PromotionSkipReason = 'no_site' | 'unconfirmed_site' | 'no_email';

export type PromotionDecision =
  | { action: 'promote'; email: PromotionEmail }
  | { action: 'skip'; reason: PromotionSkipReason };

/** Domena adresu e-mail (część po @), bez wielkości liter. */
export function emailDomainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1).toLowerCase();
}

/**
 * Czy kandydat może trafić do `companies`. Automatyczna ścieżka wymaga jednocześnie:
 * - oficjalnej strony potwierdzonej (poziom `confirmed`, nie `probable`),
 * - adresu e-mail z podstrony tej samej domeny co strona,
 * - adresu, który nie ma domeny z brakiem MX (status `missing` oznacza, że domena nie przyjmuje poczty).
 * Duplikaty są sprawdzane osobno, tuż przed zapisem, w tej samej transakcji.
 */
export function decidePromotion(input: { site: PromotionSite | null; emails: PromotionEmail[] }): PromotionDecision {
  if (!input.site) return { action: 'skip', reason: 'no_site' };
  if (input.site.level !== 'confirmed') return { action: 'skip', reason: 'unconfirmed_site' };

  const siteDomain = input.site.domain.toLowerCase();
  const verified = input.emails.find(
    (candidate) => emailDomainOf(candidate.email) === siteDomain && candidate.mxStatus !== 'missing',
  );
  if (!verified) return { action: 'skip', reason: 'no_email' };
  return { action: 'promote', email: verified };
}
