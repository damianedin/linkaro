/**
 * Gotowość ręcznej wysyłki e-maila z panelu. Czysta logika bez bazy i bez sieci.
 * Każda przeszkoda jest jawna i pokazywana w panelu. Wysyłka przechodzi dalej tylko, gdy lista jest pusta.
 */

export type SendBlocker =
  | 'outreach_stopped'
  | 'compliance_review_required'
  | 'legal_gate'
  | 'smtp_not_configured'
  | 'smtp_secret_missing'
  | 'public_url_missing'
  | 'no_active_template'
  | 'not_eligible'
  | 'settings_missing';

export const SEND_BLOCKER_LABEL: Record<SendBlocker, string> = {
  outreach_stopped: 'outreach zatrzymany (STOP)',
  compliance_review_required: 'COMPLIANCE REVIEW REQUIRED: brak udokumentowanego zatwierdzenia polityki outreach',
  legal_gate: 'bramka prawna: LEGAL_RULES_APPROVED nie jest „true”',
  smtp_not_configured: 'poczta SMTP (IONOS) nie jest skonfigurowana',
  smtp_secret_missing: 'brak sekretu hasła SMTP',
  public_url_missing: 'brak PUBLIC_API_BASE_URL (link wypisu)',
  no_active_template: 'brak aktywnej wersji szablonu',
  not_eligible: 'firma nie kwalifikuje się do kontaktu (zob. blokady podglądu)',
  settings_missing: 'brakuje ustawień do akceptacji',
};

export interface SendReadinessFacts {
  /** Główny przełącznik outreachu; domyślnie wyłączony. */
  outreachEnabled: boolean;
  /** Zapisane zatwierdzenie polityki outreach (kto, kiedy, dokument). Sama flaga LEGAL_RULES_APPROVED nim nie jest. */
  complianceReviewed: boolean;
  legalRulesApproved: boolean;
  smtpConfigured: boolean;
  smtpSecretPresent: boolean;
  publicUrlSet: boolean;
  hasActiveTemplate: boolean;
}

/** Przeszkody ustawień serwera (bez konkretnej firmy). */
export function sendReadinessBlockers(facts: SendReadinessFacts): SendBlocker[] {
  const blockers: SendBlocker[] = [];
  if (!facts.outreachEnabled) blockers.push('outreach_stopped');
  if (!facts.complianceReviewed) blockers.push('compliance_review_required');
  if (!facts.legalRulesApproved) blockers.push('legal_gate');
  if (!facts.smtpConfigured) blockers.push('smtp_not_configured');
  if (facts.smtpConfigured && !facts.smtpSecretPresent) blockers.push('smtp_secret_missing');
  if (!facts.publicUrlSet) blockers.push('public_url_missing');
  if (!facts.hasActiveTemplate) blockers.push('no_active_template');
  return blockers;
}

export interface PreviewSendFacts {
  eligible: boolean;
  missingSettings: string[];
  templateDraft: boolean;
}

/** Przeszkody dotyczące konkretnej firmy i podglądu. */
export function previewSendBlockers(facts: PreviewSendFacts): SendBlocker[] {
  const blockers: SendBlocker[] = [];
  if (facts.templateDraft) blockers.push('no_active_template');
  if (!facts.eligible) blockers.push('not_eligible');
  if (facts.missingSettings.length > 0) blockers.push('settings_missing');
  return blockers;
}
