import { normalizeName } from '../normalize.js';
import { decodeHtmlEntities } from './email-extract.js';

/** Słowa bez znaczenia przy tworzeniu nazwy domeny. */
export const DOMAIN_STOPWORDS = new Set(['the', 'and', 'of', 'group', 'holdings', 'holding', 'company', 'uk', 'international']);
const GUESS_TLDS = ['co.uk', 'com', 'uk'] as const;

/** Katalogi, portale i media społecznościowe: nigdy nie są „oficjalną stroną” firmy. */
export const BLOCKED_SITE_SUFFIXES = [
  'facebook.com',
  'm.facebook.com',
  'instagram.com',
  'linkedin.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'tiktok.com',
  'yell.com',
  'checkatrade.com',
  'endvex.fictional',
  'opencorporates.com',
  'companieshouse.gov.uk',
  'find-and-update.company-information.service.gov.uk',
  'checkvex.fictional',
  'vexintheuk.fictional',
  'bizvex.fictional',
  '192.com',
  'yelp.co.uk',
  'yelp.com',
  'google.com',
  'bing.com',
  'duckduckgo.com',
  'wikipedia.org',
  'gov.uk',
  'trustpilot.com',
  'thomsonlocal.com',
  'freeindex.co.uk',
  'bark.com',
  'cylexvex.fictional',
  'cylexvex.fictional',
  'tavily.com',
  'tinyvex.fictional',
  'brittvex.fictional',
  'electvex.fictional',
  'clearvex.fictional',
  'energyvex.fictional',
  'dunbrenpress.fictional',
  'housevex.fictional',
  'filevex.fictional',
  'tracxn.com',
  'marketvex.fictional',
  'globalvex.fictional',
  'nextdoor.co.uk',
  'cleanvex.fictional',
  'industrivex.fictional',
  'brenmaids.fictional',
  'gbrivex.fictional',
  'dnb.com',
];

export function isBlockedSiteHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/\.$/, '');
  return BLOCKED_SITE_SUFFIXES.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

/**
 * Kandydackie domeny z nazwy firmy: „Example Cleaning Ltd” → Example Cleaning.co.uk, Example Cleaning.com, …
 * Najwyżej 6 nazw (2 warianty × 3 domeny najwyższego poziomu). Każda musi zostać potwierdzona na stronie.
 */
export function candidateHosts(companyName: string): string[] {
  const tokens = normalizeName(companyName)
    .split(' ')
    .filter((t) => t.length > 0 && !DOMAIN_STOPWORDS.has(t));
  if (tokens.length === 0 || tokens.length > 6) return [];

  const bases = new Set<string>();
  bases.add(tokens.join(''));
  bases.add(tokens.join('-'));

  const hosts: string[] = [];
  for (const base of bases) {
    if (base.length < 3 || base.length > 60 || !/^[a-z0-9-]+$/.test(base)) continue;
    for (const tld of GUESS_TLDS) hosts.push(`${base}.${tld}`);
  }
  return hosts;
}

/** Tekst strony po usunięciu znaczników i normalizacji (małe litery, bez interpunkcji). */
export function pageText(html: string): string {
  const withoutScripts = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return normalizeName(decodeHtmlEntities(withoutScripts));
}

export interface SiteConfirmationInput {
  html: string;
  companyName: string;
  companyNumber: string;
  postcodeRaw: string | null;
}

export interface SiteEvidence {
  companyNumberOnPage: boolean;
  /** Numer rejestrowy występuje w pobliżu nazwy badanej firmy (nie tylko gdziekolwiek na stronie). */
  numberNearName: boolean;
  nameOnPage: boolean;
  postcodeOnPage: boolean;
}

export interface SiteConfirmation {
  level: 'confirmed' | 'probable';
  evidence: SiteEvidence;
}

/** Maksymalna odległość (w znakach znormalizowanego tekstu) między nazwą firmy a jej numerem na stronie. */
export const NAME_NUMBER_WINDOW = 160;

/** Pozycje wystąpień całego słowa (lub frazy) w znormalizowanym tekście. Wejście zawiera wyłącznie [a-z0-9 ]. */
function occurrences(text: string, needle: string): number[] {
  if (needle.length === 0) return [];
  const positions: number[] = [];
  for (const match of text.matchAll(new RegExp(`(?:^| )${needle}(?= |$)`, 'g'))) {
    positions.push((match.index ?? 0) + (match[0].startsWith(' ') ? 1 : 0));
  }
  return positions;
}

/**
 * Potwierdzenie, że strona należy do firmy. Dowody:
 *  - nazwa firmy i jej numer rejestrowy (CH) występujące obok siebie (w oknie NAME_NUMBER_WINDOW) → confirmed.
 *    Sam numer gdziekolwiek na stronie nie wystarcza: strona grupy może podawać numer spółki zależnej.
 *  - nazwa + kod pocztowy siedziby → probable (bez powiązania numeru; wymaga ręcznego przeglądu).
 * Brak dowodów → null.
 */
export function confirmSite(input: SiteConfirmationInput): SiteConfirmation | null {
  const text = pageText(input.html);
  const nameNorm = normalizeName(input.companyName);
  const namePositions = occurrences(text, nameNorm);
  const nameOnPage = namePositions.length > 0;

  // Pusty lub niealfanumeryczny numer nie może potwierdzić strony (pusty wzorzec pasowałby wszędzie).
  const number = input.companyNumber.toLowerCase().replace(/[^a-z0-9]/g, '');
  const numberPositions = number.length >= 6 ? occurrences(text, number) : [];
  const numberOnPage = numberPositions.length > 0;
  const numberNearName = namePositions.some((n) => numberPositions.some((p) => Math.abs(n - p) <= NAME_NUMBER_WINDOW));

  const compactPostcode = (input.postcodeRaw ?? '').toLowerCase().replace(/\s+/g, '');
  const compactText = text.replace(/\s+/g, '');
  const postcodeOnPage = compactPostcode.length >= 5 && compactText.includes(compactPostcode);

  const evidence = { companyNumberOnPage: numberOnPage, numberNearName, nameOnPage, postcodeOnPage };
  if (nameOnPage && numberNearName) return { level: 'confirmed', evidence };
  if (nameOnPage && postcodeOnPage) return { level: 'probable', evidence };
  return null;
}

const CONTACT_HINT = /contact|kontakt|about|team|people|staff|meet-|find-us|our-story|who-we-are/i;
const FALLBACK_PATHS = ['/contact', '/contact-us', '/about', '/about-us'];
const MAX_CONTACT_PAGES = 4;

/** Linki na stronie głównej prowadzące do kontaktu/o firmie (tylko ta sama domena). Dodaje typowe ścieżki, gdy brak trafień. */
export function selectContactUrls(html: string, homeUrl: URL): URL[] {
  const siteHost = homeUrl.hostname.toLowerCase().replace(/^www\./, '');
  const found: URL[] = [];
  const seen = new Set<string>([homeUrl.href]);
  const push = (candidate: URL) => {
    const normalized = new URL(candidate.href);
    normalized.hash = '';
    if (normalized.hostname.toLowerCase().replace(/^www\./, '') !== siteHost) return;
    if (seen.has(normalized.href)) return;
    seen.add(normalized.href);
    found.push(normalized);
  };

  for (const match of html.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = match[1] ?? '';
    const label = (match[2] ?? '').replace(/<[^>]+>/g, ' ');
    if (/^(mailto|tel|javascript):/i.test(href)) continue;
    if (!CONTACT_HINT.test(href) && !CONTACT_HINT.test(label)) continue;
    try {
      push(new URL(href, homeUrl));
    } catch {
      continue;
    }
    if (found.length >= MAX_CONTACT_PAGES) return found;
  }
  for (const path of FALLBACK_PATHS) {
    if (found.length >= MAX_CONTACT_PAGES) break;
    push(new URL(path, homeUrl));
  }
  return found;
}
