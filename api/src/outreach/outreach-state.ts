/**
 * Stan kontaktu z firmą wyliczany z istniejących danych (bez osobnej tabeli statusów).
 * Czysta logika: nic nie zapisuje i niczego nie wysyła.
 */
export type OutreachStatus =
  | 'DRAFT' | 'CONTACT_READY' | 'COMPLIANCE_REVIEW_REQUIRED' | 'APPROVED_FOR_CONTACT' | 'READY_FOR_QUEUE' | 'SCHEDULED'
  | 'APPROVAL_STALE' | 'SENDING' | 'SENT' | 'DELIVERY_UNCERTAIN' | 'FAILED' | 'REPLIED' | 'SUPPRESSED';

/** Po tym czasie „sending” bez wyniku oznacza przerwany proces: tylko ręczny przegląd, bez ponawiania. */
export const STALE_SENDING_MINUTES = 10;

export interface OutreachFacts {
  suppressed: boolean;
  replied: boolean;
  send: { status: 'sending' | 'sent' | 'failed'; error: string | null; ageMinutes: number } | null;
  failedAttempts: number;
  contactReady: boolean;
  channelEligible: boolean;
  approval: 'approved' | 'deferred' | 'stale' | null;
  /** Czy zgoda compliance i główny przełącznik outreachu pozwalają na wysyłkę. */
  gatesOpen: boolean;
  autoEnabled: boolean;
}

export function outreachStatus(facts: OutreachFacts): OutreachStatus {
  if (facts.replied) return 'REPLIED';
  if (facts.suppressed) return 'SUPPRESSED';
  const send = facts.send;
  if (send?.status === 'sent') return 'SENT';
  if (send?.status === 'sending') {
    return send.error?.startsWith('NIEPEWNE') || send.ageMinutes >= STALE_SENDING_MINUTES ? 'DELIVERY_UNCERTAIN' : 'SENDING';
  }
  if (facts.failedAttempts >= 3) return 'FAILED';
  if (!facts.contactReady) return 'DRAFT';
  if (!facts.channelEligible) return 'COMPLIANCE_REVIEW_REQUIRED';
  if (facts.approval === 'stale') return 'APPROVAL_STALE';
  if (facts.approval !== 'approved') return 'CONTACT_READY';
  if (!facts.gatesOpen) return 'APPROVED_FOR_CONTACT';
  return facts.autoEnabled ? 'SCHEDULED' : 'READY_FOR_QUEUE';
}
