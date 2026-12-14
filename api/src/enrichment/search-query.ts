import { normalizeName, normalizePostcode } from '../normalize.js';
import { BLOCKED_SITE_SUFFIXES, DOMAIN_STOPWORDS, isBlockedSiteHost } from './website-match.js';

export interface SearchCompany {
  name: string;
  city: string | null;
  postcode: string | null;
  company_number: string | null;
}

export interface BuiltSearchQuery {
  text: string;
  /** Katalogi, rejestry i portale wykluczane po stronie wyszukiwarki (ta sama lista co filtr po stronach). */
  excludeDomains: readonly string[];
}

const LEGAL_FORM_TAIL = /(\s+(ltd|limited|llp|plc|cic))+\.?\s*$/i;
const MIN_TOKEN_LENGTH = 3;

/** Nazwa do cudzysłowu w zapytaniu: bez form prawnych i cudzysłowów. */
function displayName(name: string): string {
  return name.replace(LEGAL_FORM_TAIL, '').replace(/["“”]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Zapytanie dla Tavily: nazwa w cudzysłowie (dokładne dopasowanie), miasto, outward code kodu pocztowego,
 * numer rejestrowy (jeśli znany — pojawia się na oficjalnych stronach) i wskazówka „official website”.
 * Katalogi i rejestry są wykluczane parametrem exclude_domains, więc nie zużywają wyników.
 */
export function buildSearchQuery(company: SearchCompany): BuiltSearchQuery {
  const parts: string[] = [];
  const name = displayName(company.name);
  if (name) parts.push(`"${name}"`);

  const city = company.city?.trim();
  if (city) parts.push(city);

  const { outward } = normalizePostcode(company.postcode ?? undefined);
  if (outward) parts.push(outward);

  const number = company.company_number?.trim();
  if (number) parts.push(number);

  parts.push('official website');
  return { text: parts.join(' '), excludeDomains: [...BLOCKED_SITE_SUFFIXES] };
}

function hostOfRaw(raw: string): string | null {
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return null;
  }
}

/** Liczba tokenów nazwy i miasta, które występują w etykiecie domeny (bez kropek i myślników). */
function domainMatchScore(host: string, company: SearchCompany): number {
  const label = host.replace(/[^a-z0-9]/g, '');
  const nameTokens = normalizeName(company.name)
    .split(' ')
    .filter((t) => t.length >= MIN_TOKEN_LENGTH && !DOMAIN_STOPWORDS.has(t));
  const nameScore = nameTokens.length > 0 ? nameTokens.filter((t) => label.includes(t)).length / nameTokens.length : 0;

  const cityToken = company.city ? normalizeName(company.city).replace(/\s+/g, '') : '';
  const cityScore = cityToken.length >= MIN_TOKEN_LENGTH && label.includes(cityToken) ? 0.5 : 0;

  return nameScore * 3 + cityScore;
}

/**
 * Porządkuje wyniki wyszukiwarki: pomija zablokowane i nieparsowalne adresy, usuwa duplikaty domen
 * i stawia wyżej domeny zgodne z nazwą i miastem. To tylko kolejność sprawdzania — potwierdzenie
 * na stronie (numer rejestrowy lub nazwa + kod pocztowy) nadal jest wymagane.
 */
export function rankSearchUrls(urls: readonly string[], company: SearchCompany): string[] {
  const seenHosts = new Set<string>();
  const candidates: Array<{ url: string; score: number }> = [];

  for (const url of urls) {
    const host = hostOfRaw(url);
    if (!host || isBlockedSiteHost(host) || seenHosts.has(host)) continue;
    seenHosts.add(host);
    candidates.push({ url, score: domainMatchScore(host, company) });
  }

  return candidates.sort((a, b) => b.score - a.score).map((c) => c.url);
}
