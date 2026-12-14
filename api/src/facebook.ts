import { decodeHtmlEntities } from './enrichment/email-extract.js';

/**
 * Strona FB firmy: jeden kanoniczny zapis `https://www.facebook.com/<strona>` dla importu CSV, edycji karty
 * i automatu. Odrzucane są linki, które nie wskazują strony firmy (udostępnianie, wtyczki, logowanie, grupy, posty).
 */

export const FACEBOOK_URL_MAX = 300;
const CANONICAL_ORIGIN = 'https://www.facebook.com';

/** facebook.com, www./m./web./mbasic./business. oraz wersje językowe (en-gb.facebook.com); fb.com. */
const FACEBOOK_HOST = /^(?:(?:www|m|web|mbasic|business|touch|[a-z]{2}-[a-z]{2})\.)?(?:facebook|fb)\.com$/;

/** Pierwszy segment ścieżki, który nigdy nie jest stroną firmy. */
const NOT_A_PAGE = new Set([
  'sharer', 'sharer.php', 'share', 'share.php', 'plugins', 'dialog', 'login', 'login.php', 'logout.php', 'recover',
  'tr', 'l.php', 'help', 'policies', 'policy.php', 'privacy', 'terms', 'legal', 'about', 'settings', 'notifications',
  'messages', 'friends', 'home.php', 'search', 'hashtag', 'watch', 'reel', 'reels', 'stories', 'story.php',
  'photo', 'photo.php', 'photos', 'permalink.php', 'events', 'groups', 'marketplace', 'gaming', 'ads', 'business',
  'pages_reaction_units', 'v2.0', 'v3.0', 'sdk', 'connect', 'fbml', 'campaign', 'careers', 'directory', 'media',
  'profile', 'people.php', 'note.php', 'notes', 'video.php', 'videos', 'live', 'fundraisers', 'offers', 'jobs',
]);

/** Nazwa strony: litery, cyfry, kropki, myślniki (np. „bloomhairedi”, „example-cleaning-123456789”). */
const PAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9.\-]{1,99}$/;
const NUMERIC_ID = /^\d{5,25}$/;

/** Zwraca kanoniczny adres strony FB albo null, gdy adres nie wskazuje strony firmy na Facebooku. */
export function normalizeFacebookUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value === '' || value.length > FACEBOOK_URL_MAX * 2) return null;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value.replace(/^\/\//, '')}`);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || url.port) return null;
  if (!FACEBOOK_HOST.test(url.hostname.toLowerCase())) return null;

  let segments: string[];
  try {
    segments = url.pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
  // Stary zapis z hashbangiem: facebook.com/#!/NazwaStrony
  if (segments.length === 0 && url.hash.startsWith('#!/')) segments = url.hash.slice(3).split(/[/?]/).filter(Boolean);
  if (segments[0]?.toLowerCase() === 'pg') segments = segments.slice(1);
  const first = segments[0];
  if (!first) return null;
  const lower = first.toLowerCase();

  let canonical: string | null = null;
  if (lower === 'profile.php') {
    const id = url.searchParams.get('id') ?? '';
    canonical = NUMERIC_ID.test(id) ? `${CANONICAL_ORIGIN}/profile.php?id=${id}` : null;
  } else if (lower === 'people' || lower === 'pages') {
    // facebook.com/people/Nazwa/100012345678 albo facebook.com/pages/Nazwa/123456: nazwa + identyfikator liczbowy.
    const [name, id] = [segments[1], segments[2]];
    const idOk = id !== undefined && NUMERIC_ID.test(id);
    canonical = name && idOk && /^[^\s/?#]{1,150}$/.test(name)
      ? `${CANONICAL_ORIGIN}/${lower}/${encodeURIComponent(name)}/${id}`
      : null;
  } else if (!NOT_A_PAGE.has(lower) && PAGE_NAME.test(first) && !/\.(php|html?)$/i.test(first)) {
    canonical = `${CANONICAL_ORIGIN}/${first}`;
  }
  return canonical && canonical.length <= FACEBOOK_URL_MAX ? canonical : null;
}

/** Kandydaci na adres FB w treści HTML: href, JSON-LD (sameAs, także z ukośnikami \/) i zwykły tekst. */
const FACEBOOK_IN_HTML = /(?:https?:)?\\?\/\\?\/(?:[a-z-]+\.)?(?:facebook|fb)\.com(?:\\?\/[^\s"'<>()\\,]*)+(?:\?[^\s"'<>()\\]*)?/gi;

/** Wszystkie strony FB wskazane w HTML (kanonicznie), z liczbą wystąpień, w kolejności pierwszego wystąpienia. */
export function extractFacebookUrls(html: string): Array<{ url: string; count: number }> {
  const found = new Map<string, number>();
  const text = decodeHtmlEntities(html);
  for (const match of text.matchAll(FACEBOOK_IN_HTML)) {
    const url = normalizeFacebookUrl(match[0].replace(/\\\//g, '/'));
    if (url) found.set(url, (found.get(url) ?? 0) + 1);
  }
  return [...found.entries()].map(([url, count]) => ({ url, count }));
}

/**
 * Strona FB firmy z podstron jej potwierdzonej strony WWW: najczęściej linkowana (nagłówek + stopka),
 * przy remisie pierwsza znaleziona. Brak linków = null.
 */
export function pickFacebookUrl(pagesHtml: readonly string[]): string | null {
  const totals = new Map<string, number>();
  for (const html of pagesHtml) {
    for (const { url, count } of extractFacebookUrls(html)) totals.set(url, (totals.get(url) ?? 0) + count);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [url, count] of totals) {
    if (count > bestCount) {
      best = url;
      bestCount = count;
    }
  }
  return best;
}
