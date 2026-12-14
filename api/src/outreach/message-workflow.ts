/**
 * Czysta logika kontroli przed podglądem i akceptacją. Bez bazy i bez sieci (łatwa do testowania).
 * Wysyłka nie jest tu obecna. Aktywna wersja szablonu jest zatwierdzana ręcznie (zob. template-store.ts).
 */

export interface EligibilityFacts {
  companyStatus: 'pending' | 'approved' | 'rejected';
  source: string;
  email: string | null;
  verificationStatus: 'needs_review' | 'verified' | 'rejected' | null;
  contactHold: boolean;
  suppressed: boolean;
}

export type Blocker =
  | 'fixture_source'
  | 'company_not_approved'
  | 'no_email'
  | 'email_not_verified'
  | 'contact_hold'
  | 'suppressed';

export interface EligibilityResult {
  eligible: boolean;
  blockers: Blocker[];
}

/** Kontrola danych firmy i możliwości legalnego kontaktu. Każda przeszkoda blokuje podgląd. */
export function evaluateEligibility(facts: EligibilityFacts): EligibilityResult {
  const blockers: Blocker[] = [];
  if (facts.source === 'fixture') blockers.push('fixture_source');
  if (facts.companyStatus !== 'approved') blockers.push('company_not_approved');
  if (!facts.email) blockers.push('no_email');
  if (facts.verificationStatus !== 'verified') blockers.push('email_not_verified');
  if (facts.contactHold) blockers.push('contact_hold');
  if (facts.suppressed) blockers.push('suppressed');
  return { eligible: blockers.length === 0, blockers };
}

export const BLOCKER_LABEL: Record<Blocker, string> = {
  fixture_source: 'dane testowe (fixture)',
  company_not_approved: 'firma nie jest zatwierdzona',
  no_email: 'brak adresu e-mail',
  email_not_verified: 'e-mail nie jest zweryfikowany',
  contact_hold: 'firma ma blokadę kontaktu',
  suppressed: 'adres na liście wykluczeń',
};
