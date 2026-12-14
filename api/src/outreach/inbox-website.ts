/**
 * Weryfikacja strony podanej przez klienta. Pobieranie idzie przez PageFetcher (robots, adresy publiczne, limity).
 * Sama ocena jest czysta i deterministyczna.
 */
import type { PageFetcher } from '../enrichment/fetcher.js';

export interface WebsiteOpportunity {
  url: string;
  /** Konkretne, sprawdzalne problemy strony (nie ogólna oferta). */
  issues: string[];
}

export type WebsiteCheck =
  | { ok: true; opportunity: WebsiteOpportunity | null }
  | { ok: false; reason: string };

/** Pierwszy adres z treści klienta. Akceptuje tylko https/http oraz www.; w innym razie null. */
export function extractWebsiteUrl(text: string): string | null {
  const match = /\b((?:https?:\/\/)?(?:www\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"']*)?)/i.exec(text);
  if (!match?.[1]) return null;
  const raw = match[1].replace(/[.,;)]+$/, '');
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

/** Konkretne problemy techniczne wynikające z HTML (bez zgadywania zawartości). */
export function assessHtml(html: string, finalUrl: URL): string[] {
  const issues: string[] = [];
  if (finalUrl.protocol !== 'https:') issues.push('the site is not served over a secure (https) connection');
  if (!/<title[^>]*>\s*[^<\s][^<]*<\/title>/i.test(html)) issues.push('the page has no title tag');
  if (!/<meta[^>]+name=["']viewport["']/i.test(html)) issues.push('the page has no viewport tag, so it may not adapt to phones');
  if (!/<meta[^>]+name=["']description["']/i.test(html)) issues.push('the page has no meta description');
  return issues;
}

export async function verifyWebsite(url: string, fetcher: PageFetcher): Promise<WebsiteCheck> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: 'Niepoprawny adres strony.' };
  }
  const result = await fetcher.fetchHtml(parsed);
  if (!result.ok) return { ok: false, reason: `Strona niedostępna (${result.reason}).` };
  const issues = assessHtml(result.html, result.url);
  return { ok: true, opportunity: issues.length > 0 ? { url: result.url.toString(), issues } : null };
}
