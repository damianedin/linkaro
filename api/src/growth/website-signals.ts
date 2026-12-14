/**
 * Growth v2 – sygnały jakości strony WWW do Lead Intelligence (wstępna ocena PRZED pełnym audytem Tidyrow).
 * Wyłącznie analiza HTML strony głównej już pobranej przez fetcher (robots.txt, limity) – bez dodatkowych żądań.
 */

export interface WebsiteSignals {
  reachable: boolean;
  https: boolean;
  /** Czas odpowiedzi strony głównej (TTFB + pobranie HTML), ms. */
  responseMs: number | null;
  htmlBytes: number;
  mobileViewport: boolean;
  analytics: string[];
  seo: { title: boolean; metaDescription: boolean; h1: boolean; titleLength: number };
  leadCapture: boolean;
  /** Klikalny e-mail albo telefon opublikowany na stronie (kanał kontaktu dla bramki jakości). */
  contactLink?: boolean;
  booking: string[];
  /** Strona w budowie, zaparkowana albo prawie pusta. */
  thin: boolean;
  /** Rok w stopce znacznie starszy niż bieżący (porzucona strona). */
  staleYear: number | null;
}

const ANALYTICS: readonly [string, RegExp][] = [
  ['google_analytics', /googletagmanager\.com\/gtag\/js|google-analytics\.com\/(analytics|ga)\.js|\bgtag\(\s*['"]config['"]/i],
  ['google_tag_manager', /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]{4,}/],
  ['meta_pixel', /connect\.facebook\.net\/[^"']*\/fbevents\.js|\bfbq\(\s*['"]init/i],
  ['plausible', /plausible\.io\/js/i],
  ['matomo', /matomo\.js|piwik\.js/i],
  ['clarity', /clarity\.ms\/tag/i],
  ['hotjar', /static\.hotjar\.com/i],
];

const BOOKING: readonly [string, RegExp][] = [
  ['calendly', /calendly\.com/i],
  ['fresha', /fresha\.com/i],
  ['booksy', /booksy\.com/i],
  ['setmore', /setmore\.com/i],
  ['simplybook', /simplybook\.(me|it)/i],
  ['square_appointments', /squareup\.com\/appointments|square\.site\/book/i],
  ['treatwell', /treatwell\.co\.uk/i],
  ['acuity', /acuityscheduling\.com/i],
  ['opentable', /opentable\.(co\.uk|com)/i],
  ['resdiary', /resdiary\.com/i],
  ['book_now_link', /<a\b[^>]*>\s*(book (now|online|an appointment|a table)|make a booking|reserve( a table)?)\s*<\/a>/i],
];

const THIN = /(coming soon|under construction|website (is )?coming|domain (is )?for sale|this domain is parked|launching soon)/i;

export function detectWebsiteSignals(input: { url: string; html: string | null; responseMs?: number | null; now?: Date }): WebsiteSignals {
  const html = input.html ?? '';
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? '';
  const year = (input.now ?? new Date()).getUTCFullYear();
  const years = [...text.matchAll(/(?:©|&copy;|copyright)\s*(?:\d{4}\s*[-–]\s*)?(\d{4})/gi)].map((match) => Number(match[1]));
  const footerYear = years.length ? Math.max(...years) : null;
  const hasForm = /<form\b[\s\S]*?<\/form>/i.test(html)
    && /<(input|textarea)\b[^>]*(type=["']?(email|tel)|name=["']?(email|phone|message|enquiry))/i.test(html);
  return {
    reachable: input.html !== null,
    https: /^https:\/\//i.test(input.url),
    responseMs: input.responseMs ?? null,
    htmlBytes: Buffer.byteLength(html),
    mobileViewport: /<meta[^>]+name=["']viewport["'][^>]*width=device-width/i.test(html),
    analytics: ANALYTICS.filter(([, pattern]) => pattern.test(html)).map(([name]) => name),
    seo: {
      title: title.length > 0,
      metaDescription: /<meta[^>]+name=["']description["'][^>]+content=["'][^"']{20,}/i.test(html),
      h1: /<h1\b[^>]*>[\s\S]*?\S[\s\S]*?<\/h1>/i.test(html),
      titleLength: title.length,
    },
    leadCapture: hasForm || /wa\.me\/|api\.whatsapp\.com|tawk\.to|intercom|livechat|crisp\.chat/i.test(html),
    contactLink: /href=["'](mailto:[^"'?]*@|tel:\+?\d)/i.test(html),
    booking: BOOKING.filter(([, pattern]) => pattern.test(html)).map(([name]) => name),
    thin: input.html !== null && (THIN.test(text) || text.length < 300),
    staleYear: footerYear !== null && footerYear <= year - 3 ? footerYear : null,
  };
}
