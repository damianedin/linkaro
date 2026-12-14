/** Domeny darmowych dostawców nie są sygnałem tożsamości firmy (ETAP1 P-10, ETAP2 §7.1). */
export const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'hotmail.co.uk',
  'live.com',
  'yahoo.com',
  'yahoo.co.uk',
  'icloud.com',
  'aol.com',
  'btinternet.com',
  'sky.com',
  'talktalk.net',
  'protonmail.com',
]);

const LEGAL_SUFFIX = /\b(ltd|limited|plc|llp)\b/g;

/** Nazwa do porównań: bez akcentów, małe litery, bez form prawnych i interpunkcji. Oryginał jest zachowywany osobno. */
export function normalizeName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(LEGAL_SUFFIX, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function normalizeEmail(raw: string | undefined): string | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase().replace(/^mailto:/, '');
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}

export function domainOf(email: string | null, website: string | undefined): string | null {
  let host: string | null = null;
  if (email) {
    host = email.split('@')[1] ?? null;
  } else if (website) {
    try {
      const url = new URL(website.includes('://') ? website : `https://${website}`);
      host = url.hostname;
    } catch {
      host = null;
    }
  }
  if (!host) return null;
  return host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

export function isFreeEmailDomain(domain: string): boolean {
  return FREE_EMAIL_DOMAINS.has(domain);
}

/** Kod pocztowy: wielkie litery, bez spacji. Zwraca też outward code (np. SW1A z SW1A1AA). */
export function normalizePostcode(raw: string | undefined): { postcode: string | null; outward: string | null } {
  if (!raw) return { postcode: null, outward: null };
  const compact = raw.toUpperCase().replace(/\s+/g, '');
  if (compact.length < 5 || compact.length > 8) return { postcode: null, outward: null };
  return { postcode: compact, outward: compact.slice(0, -3) };
}
