import { identityMatchSql } from './suppression-identity.js';
import type pg from 'pg';
import { MAIL_FROM_ADDRESS, MAIL_FROM_NAME, MAIL_REPLY_TO } from '../mail/config.js';
import { renderOutreachEmail, SITE_URL, type RenderedEmail } from './email-template.js';
import { BLOCKER_LABEL, evaluateEligibility, type Blocker, type EligibilityResult } from './message-workflow.js';
import type { TemplateVersion } from './template-store.js';

/** Ustawienia wiadomości z zmiennych środowiskowe. Brak wartości nie blokuje podglądu, blokuje akceptację. */
export interface MessageSettings {
  /** Publiczny adres API (HTTPS), pod którym działa /unsubscribe/:token. Bez niego link wypisu jest próbny. */
  publicApiBaseUrl: string | null;
  registerUrl: string;
}

export function loadMessageSettings(env: Record<string, string | undefined>): MessageSettings {
  const base = env.PUBLIC_API_BASE_URL?.trim() || null;
  const register = env.REGISTER_URL?.trim() || `${SITE_URL}/`;
  if (base !== null && !base.startsWith('https://')) throw new Error('PUBLIC_API_BASE_URL musi być HTTPS');
  if (!register.startsWith('https://')) throw new Error('REGISTER_URL musi być HTTPS');
  return { publicApiBaseUrl: base, registerUrl: register };
}

/**
 * Link wypisu: publiczna strona /unsubscribe/:token, gdy API ma publiczny adres HTTPS.
 * Bez niego wypis działa przez e-mail na info@linkaro.co.uk z tokenem w temacie (PECR: prosty sposób rezygnacji);
 * administrator oznacza taką firmę w panelu przyciskiem „Wypisz”.
 */
export function unsubscribeUrlFor(settings: MessageSettings, token: string): string {
  if (settings.publicApiBaseUrl !== null) return `${settings.publicApiBaseUrl}/unsubscribe/${token}`;
  return `mailto:${MAIL_FROM_ADDRESS}?subject=${encodeURIComponent(`Unsubscribe ${token}`)}`;
}

/** Źródła obrazów maila: `cid:` przy wysyłce, `data:` w podglądzie panelu. */
export interface EmailImages {
  logoSrc?: string;
  backgroundSrc?: string;
}

export interface CompanyRow {
  id: string;
  name: string;
  email: string | null;
  status: 'pending' | 'approved' | 'rejected';
  source_code: string;
  verification_status: 'needs_review' | 'verified' | 'rejected' | null;
  contact_hold: boolean;
  identity_blocked: boolean;
  unsubscribe_token: string;
  company_number?: string | null;
}

export interface PreviewResult {
  company: { id: string; name: string; email: string | null };
  sender: { name: string; address: string; replyTo: string };
  /** Wersja szablonu użyta do podglądu (aktywna). */
  templateVersionNo: number;
  email: RenderedEmail;
  eligibility: { eligible: boolean; blockers: { code: Blocker; label: string }[] };
  /** Ustawienia brakujące do akceptacji (publiczny URL wypisu). */
  missingSettings: string[];
  /** true, gdy link wypisu w podglądzie jest próbny i nie zadziała. */
  previewOnlyUnsubscribe: boolean;
}

export async function findCompany(pool: pg.Pool, companyId: string): Promise<CompanyRow | null> {
  const result = await pool.query<CompanyRow>(
    `SELECT id, name, email, status, source_code, verification_status, contact_hold, unsubscribe_token, company_number,
            ${identityMatchSql('')} AS identity_blocked
       FROM companies WHERE id = $1`,
    [companyId],
  );
  return result.rows[0] ?? null;
}

export async function isSuppressed(pool: pg.Pool, email: string | null): Promise<boolean> {
  if (!email) return false;
  const result = await pool.query('SELECT 1 FROM contact_suppressions WHERE email_norm = lower($1) LIMIT 1', [email]);
  return (result.rowCount ?? 0) > 0;
}

export function eligibilityOf(company: CompanyRow, suppressed: boolean): EligibilityResult {
  return evaluateEligibility({
    companyStatus: company.status,
    source: company.source_code,
    email: company.email,
    verificationStatus: company.verification_status,
    contactHold: company.contact_hold,
    // Tożsamość firmy (np. po zmianie e-maila) blokuje podgląd jak wypis.
    suppressed: suppressed || company.identity_blocked,
  });
}

/** Buduje podgląd z nazwą firmy z bazy i aktywną wersją szablonu. Nic nie zapisuje i nic nie wysyła. */
export async function buildPreview(
  pool: pg.Pool,
  company: CompanyRow,
  settings: MessageSettings,
  template: TemplateVersion,
  images: EmailImages = {},
): Promise<PreviewResult> {
  const suppressed = await isSuppressed(pool, company.email);
  const eligibility = eligibilityOf(company, suppressed);

  const email = renderOutreachEmail({
    companyName: company.name,
    registerUrl: settings.registerUrl,
    unsubscribeUrl: unsubscribeUrlFor(settings, company.unsubscribe_token),
    content: template.content,
    ...(images.logoSrc ? { logoSrc: images.logoSrc } : {}),
    ...(images.backgroundSrc ? { backgroundSrc: images.backgroundSrc } : {}),
  });

  // Wypis przez e-mail jest pełnoprawną drogą rezygnacji, więc brak publicznego URL nie blokuje wysyłki.
  const missingSettings: string[] = [];

  return {
    company: { id: company.id, name: company.name, email: company.email },
    sender: { name: MAIL_FROM_NAME, address: MAIL_FROM_ADDRESS, replyTo: MAIL_REPLY_TO },
    templateVersionNo: template.versionNo,
    email,
    eligibility: {
      eligible: eligibility.eligible,
      blockers: eligibility.blockers.map((code) => ({ code, label: BLOCKER_LABEL[code] })),
    },
    missingSettings,
    previewOnlyUnsubscribe: false,
  };
}
