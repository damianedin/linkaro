import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

/**
 * Growth v2 / P6: „Claim your business” – logika (bez publicznego formularza i bez wysyłki e-maili).
 *
 *   submitted → verification_pending → verified → approved (decyzja człowieka) → właściciel uzupełnia dane
 *   każdy stan aktywny → rejected | expired | withdrawn
 *
 * Metody weryfikacji:
 *  - email_domain: kod na adres w DOMENIE FIRMY (adres z innej domeny jest odrzucany); wysyłka – TODO (osobna zgoda);
 *  - companies_house_officer: imię i nazwisko zgłaszającego zgodne z aktywnym dyrektorem z CH (+ decyzja człowieka);
 *  - manual_document: dokument oceniany ręcznie.
 * Zatwierdzenie (approved) zawsze wymaga człowieka. Kody przechowywane tylko jako SHA-256.
 */

export type ClaimStatus = 'submitted' | 'verification_pending' | 'verified' | 'approved' | 'rejected' | 'expired' | 'withdrawn';
export type ClaimMethod = 'email_domain' | 'companies_house_officer' | 'manual_document';

export const CLAIM_CODE_TTL_MS = 30 * 60_000;
export const CLAIM_MAX_ATTEMPTS = 5;
export const OWNER_EDITABLE_FIELDS = ['website', 'email', 'phone', 'description', 'facebook_url', 'opening_hours'] as const;
export type OwnerField = (typeof OWNER_EDITABLE_FIELDS)[number];

const TRANSITIONS: Readonly<Record<ClaimStatus, readonly ClaimStatus[]>> = {
  submitted: ['verification_pending', 'verified', 'rejected', 'withdrawn'],
  verification_pending: ['verified', 'rejected', 'expired', 'withdrawn'],
  verified: ['approved', 'rejected', 'withdrawn'],
  approved: [],
  rejected: [],
  expired: [],
  withdrawn: [],
};

export class ClaimError extends Error {}

export function assertTransition(from: ClaimStatus, to: ClaimStatus, actor: { human: boolean }): void {
  if (!TRANSITIONS[from].includes(to)) throw new ClaimError(`niedozwolone przejście ${from} → ${to}`);
  if ((to === 'approved' || to === 'rejected') && !actor.human) throw new ClaimError('decyzję podejmuje wyłącznie człowiek');
}

const hash = (code: string) => createHash('sha256').update(code, 'utf8').digest('hex');

/** Nowy 6-cyfrowy kod: jawny tylko do jednorazowej wysyłki; zapisywany jest skrót. */
export function issueCode(now: Date): { code: string; codeHash: string; expiresAt: Date } {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  return { code, codeHash: hash(code), expiresAt: new Date(now.getTime() + CLAIM_CODE_TTL_MS) };
}

export type CodeCheck = 'ok' | 'wrong' | 'expired' | 'locked';

export function checkCode(input: { code: string; codeHash: string | null; expiresAt: Date | null; attempts: number; now: Date }): CodeCheck {
  if (input.attempts >= CLAIM_MAX_ATTEMPTS) return 'locked';
  if (!input.codeHash || !input.expiresAt || input.now > input.expiresAt) return 'expired';
  if (!/^\d{6}$/.test(input.code)) return 'wrong';
  const a = Buffer.from(hash(input.code), 'hex');
  const b = Buffer.from(input.codeHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b) ? 'ok' : 'wrong';
}

/** email_domain: adres zgłaszającego musi być w domenie firmy (dokładnie albo poddomena). */
export function emailMatchesDomain(email: string, companyDomain: string | null): boolean {
  if (!companyDomain) return false;
  const at = email.lastIndexOf('@');
  if (at < 1) return false;
  const host = email.slice(at + 1).toLowerCase().trim();
  const domain = companyDomain.toLowerCase().replace(/^www\./, '').trim();
  return host === domain || host.endsWith(`.${domain}`);
}

/** companies_house_officer: zgodność imienia i nazwiska (kolejność „NAZWISKO, Imiona” z CH), bez tytułów. */
export function claimantMatchesOfficer(claimant: string, officers: readonly string[]): boolean {
  const tokens = (value: string) =>
    new Set(value.toLowerCase().replace(/\b(mr|mrs|ms|miss|dr|sir)\b\.?/g, ' ').split(/[^a-z]+/).filter((token) => token.length > 1));
  const wanted = tokens(claimant);
  if (wanted.size < 2) return false;
  return officers.some((officer) => {
    const have = tokens(officer);
    return [...wanted].every((token) => have.has(token));
  });
}

/** Walidacja zmian proponowanych przez właściciela (tylko dozwolone pola; adresy http(s); bez znaczników). */
export function validateOwnerUpdate(field: string, value: string): { field: OwnerField; value: string } {
  if (!(OWNER_EDITABLE_FIELDS as readonly string[]).includes(field)) throw new ClaimError(`pole ${field} nie jest edytowalne`);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2000) throw new ClaimError('pusta albo zbyt długa wartość');
  if (/[<>]/.test(trimmed)) throw new ClaimError('niedozwolone znaczniki');
  if (field === 'website' || field === 'facebook_url') {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new ClaimError('niepoprawny adres');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ClaimError('tylko http(s)');
    if (field === 'facebook_url' && !/(^|\.)facebook\.com$/.test(url.hostname)) throw new ClaimError('adres spoza facebook.com');
  }
  if (field === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(trimmed)) throw new ClaimError('niepoprawny e-mail');
  return { field: field as OwnerField, value: trimmed };
}
