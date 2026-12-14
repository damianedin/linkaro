/**
 * Trwały błąd adresu: serwer poczty odrzuca adresata na stałe (brak rekordu MX, nieistniejąca skrzynka).
 * Taki adres nie może wracać do kolejki ani liczyć się jako awaria serwera poczty, bo wtedy jeden zły
 * adres wyłączał całe AUTO MODE. Wzorce obejmują kody SMTP 5.1.1 / 5.1.2 i komunikaty wybranych dostawców.
 */
const PERMANENT_RECIPIENT_PATTERNS: readonly RegExp[] = [
  /invalid DNS MX/i,
  /A\/AAAA resource record/i,
  /\b5\.1\.[12]\b/,
  /mailbox unavailable/i,
  /user unknown/i,
  /no such user/i,
];

export function isPermanentRecipientError(message: string): boolean {
  return PERMANENT_RECIPIENT_PATTERNS.some((pattern) => pattern.test(message));
}

/** Zerwane połączenie bez odpowiedzi serwera: wiadomość mogła już zostać przyjęta, więc nie wolno jej ponawiać. */
export function isUncertainDelivery(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const detail = error as Error & { responseCode?: number; command?: string; timeoutType?: string };
  if (detail.responseCode !== undefined) return false;
  // Biblioteka nie podaje etapu przy bezczynności gniazda, więc SOCKET_TIMEOUT zawsze traktujemy jako niepewny.
  return detail.command === 'DATA' || detail.timeoutType === 'SOCKET_TIMEOUT' || /closed unexpectedly|unexpected socket close/i.test(error.message);
}
