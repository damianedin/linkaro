/**
 * Wyodrębnianie adresów e-mail WYŁĄCZNIE z treści strony (mailto:, tekst, data-cfemail).
 * Niczego nie zgaduje i nie składa adresów z fragmentów. Nie łączy się z serwerem pocztowym.
 */

const IGNORED_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.net',
  'domain.com',
  'yourdomain.com',
  'email.com',
  'sentry.io',
  'wixpress.com',
  'sentry-next.wixpress.com',
]);

const IGNORED_DOMAIN_SUFFIXES = ['.test', '.invalid', '.local', '.localhost', '.example'];
const IGNORED_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.css', '.js', '.ico'];
const IGNORED_LOCAL_PARTS = new Set(['noreply', 'no-reply', 'donotreply', 'do-not-reply', 'example', 'your.email', 'name']);

/** Adresy ogólne (skrzynki funkcyjne firmy). Wszystko inne traktujemy jako imienne (ostrożnie, dane osobowe). */
const GENERAL_LOCAL_PARTS = new Set([
  'info',
  'contact',
  'contactus',
  'enquiries',
  'enquiry',
  'hello',
  'hi',
  'office',
  'admin',
  'sales',
  'mail',
  'support',
  'reception',
  'team',
  'general',
  'help',
  'accounts',
  'bookings',
  'booking',
  'service',
  'services',
  'customerservice',
  'hr',
  'careers',
  'jobs',
  'press',
  'marketing',
  'postmaster',
]);

const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
const CF_EMAIL_PATTERN = /data-cfemail=["']([0-9a-f]{4,})["']/gi;
const MAILTO_PATTERN = /href=["']mailto:([^"'?>\s]+)/gi;

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', commat: '@', period: '.' };

/** Dekodowanie encji HTML (nazwane i numeryczne), np. &#64; → @. */
export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Cloudflare „email obfuscation”: pierwszy bajt to klucz XOR, kolejne bajty to znaki adresu. */
export function decodeCloudflareEmail(hex: string): string | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const key = Number.parseInt(hex.slice(0, 2), 16);
  let out = '';
  for (let i = 2; i < hex.length; i += 2) {
    out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16) ^ key);
  }
  return out;
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ');
}

/** Wszystkie kandydatury z HTML (małe litery, bez duplikatów), przed filtrem jakości. */
export function collectRawEmails(html: string): string[] {
  const found = new Set<string>();

  for (const match of html.matchAll(CF_EMAIL_PATTERN)) {
    const decoded = match[1] ? decodeCloudflareEmail(match[1]) : null;
    if (decoded) found.add(decoded.toLowerCase());
  }
  for (const match of html.matchAll(MAILTO_PATTERN)) {
    const raw = match[1];
    if (!raw) continue;
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
    for (const address of decodeHtmlEntities(decoded).split(/[,;]/)) {
      const trimmed = address.trim().toLowerCase();
      if (trimmed.includes('@')) found.add(trimmed);
    }
  }
  const text = decodeHtmlEntities(stripTags(html));
  for (const match of text.matchAll(EMAIL_PATTERN)) {
    found.add(match[0].replace(/\.+$/, '').toLowerCase());
  }
  return [...found];
}

/** Składnia zgodna z praktyką (uproszczony RFC 5321/5322). Nie wykonuje żadnego połączenia. */
export function isValidEmailSyntax(email: string): boolean {
  if (email.length < 3 || email.length > 254) return false;
  const at = email.lastIndexOf('@');
  if (at <= 0 || at !== email.indexOf('@')) return false;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (local.length > 64 || /^\.|\.$|\.\./.test(local)) return false;
  if (!/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+$/i.test(local)) return false;
  const labels = domain.split('.');
  if (labels.length < 2 || domain.length > 253) return false;
  if (labels.some((label) => label.length === 0 || label.length > 63 || /^-|-$/.test(label))) return false;
  if (!/^[a-z]{2,}$/i.test(labels[labels.length - 1] ?? '')) return false;
  return labels.every((label) => /^[a-z0-9-]+$/i.test(label));
}

/** Filtr fałszywych trafień: zasoby graficzne, domeny przykładowe i testowe, adresy techniczne. */
export function isLikelyRealAddress(email: string): boolean {
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (IGNORED_DOMAINS.has(domain)) return false;
  if (IGNORED_DOMAIN_SUFFIXES.some((suffix) => domain.endsWith(suffix))) return false;
  if (IGNORED_EXTENSIONS.some((ext) => domain.endsWith(ext))) return false;
  if (IGNORED_LOCAL_PARTS.has(local)) return false;
  if (/@2x$/.test(local)) return false;
  return true;
}

export type EmailKind = 'general' | 'personal';

/** Adres ogólny (skrzynka funkcyjna) lub imienny. Nieznane lokalne części są traktowane jako imienne (ostrożnie). */
export function classifyEmail(email: string): EmailKind {
  const local = email.slice(0, email.lastIndexOf('@')).toLowerCase();
  const compact = local.replace(/[._-]/g, '');
  return GENERAL_LOCAL_PARTS.has(local) || GENERAL_LOCAL_PARTS.has(compact) ? 'general' : 'personal';
}

/** Adres należy do domeny strony: dokładnie ta domena albo jej poddomena. */
export function isSiteDomainEmail(email: string, siteDomain: string): boolean {
  const domain = email.slice(email.lastIndexOf('@') + 1).toLowerCase();
  const site = siteDomain.toLowerCase().replace(/^www\./, '');
  return domain === site || domain.endsWith(`.${site}`);
}

export interface EmailCandidate {
  email: string;
  kind: EmailKind;
  sourcePageUrl: string;
}

/** Pełny potok dla jednej strony: kandydaci z HTML, filtr jakości, składnia i domena strony. */
export function extractSiteEmails(html: string, sourcePageUrl: string, siteDomain: string): EmailCandidate[] {
  const out: EmailCandidate[] = [];
  for (const raw of collectRawEmails(html)) {
    if (!isValidEmailSyntax(raw)) continue;
    if (!isLikelyRealAddress(raw)) continue;
    if (!isSiteDomainEmail(raw, siteDomain)) continue;
    out.push({ email: raw, kind: classifyEmail(raw), sourcePageUrl });
  }
  return out;
}
