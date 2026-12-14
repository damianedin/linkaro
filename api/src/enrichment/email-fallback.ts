import type { EmailKind } from './email-extract.js';
import { extractSiteEmails } from './email-extract.js';
import type { ClaimedCompany, EnrichmentDeps, MxStatus } from './runner.js';
import { buildSearchQuery, rankSearchUrls } from './search-query.js';
import { confirmSite, isBlockedSiteHost, selectContactUrls } from './website-match.js';

/** Ile wyników wyszukiwania sprawdzamy po kolei; każdy to jedna strona główna i jej podstrony kontaktowe. */
const MAX_RESULTS_CHECKED = 3;
const MAX_CONTACT_PAGES = 2;

export interface EmailFinding {
  email: string;
  kind: EmailKind;
  sourceUrl: string;
  mxStatus: MxStatus;
}

/**
 * Wybiera jeden adres do przeglądu: tylko z działającą domeną pocztową (MX „ok”), preferuje ogólny (info@, biuro@)
 * przed imiennym. Czysta funkcja, bez dostępu do sieci.
 */
export function pickReviewEmail(findings: readonly EmailFinding[]): EmailFinding | null {
  const deliverable = findings.filter((finding) => finding.mxStatus === 'ok');
  return deliverable.find((finding) => finding.kind === 'general') ?? deliverable[0] ?? null;
}

function hostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/^www\./, '');
}

function homeUrlOf(raw: string): URL | null {
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return new URL('/', url.origin);
  } catch {
    return null;
  }
}

/**
 * Szuka e-maila firmy, gdy nie znaleziono potwierdzonej strony. Wynik to propozycja dla człowieka, nie zatwierdzenie:
 * - wyszukiwarka z wykluczeniem katalogów i rejestrów (dane innych firm),
 * - tylko strony, na których nazwa firmy występuje razem z numerem rejestrowym lub kodem pocztowym,
 * - adres tylko z domeny tej strony, z działającym MX.
 * Pobieranie idzie przez ten sam fetcher co reszta wzbogacania (robots.txt, ochrona adresów, limity).
 */
export async function findEmailWithoutSite(company: ClaimedCompany, deps: EnrichmentDeps): Promise<EmailFinding | null> {
  if (!deps.search) return null;
  const query = buildSearchQuery(company);
  let links: string[];
  try {
    links = await deps.search.search(query.text, 5, { excludeDomains: query.excludeDomains, usage: { subjectId: company.id, kind: 'email_fallback' } });
  } catch {
    return null;
  }

  const findings: EmailFinding[] = [];
  let checked = 0;
  for (const link of rankSearchUrls(links, company)) {
    if (checked >= MAX_RESULTS_CHECKED) break;
    const home = homeUrlOf(link);
    if (!home || isBlockedSiteHost(home.hostname)) continue;
    checked += 1;

    const homeResult = await deps.fetcher.fetchHtml(home);
    if (!homeResult.ok || isBlockedSiteHost(homeResult.url.hostname)) continue;
    const domain = hostOf(homeResult.url);
    const pages: Array<{ url: string; html: string }> = [{ url: homeResult.url.href, html: homeResult.html }];
    for (const contactUrl of selectContactUrls(homeResult.html, homeResult.url).slice(0, MAX_CONTACT_PAGES)) {
      const result = await deps.fetcher.fetchHtml(contactUrl);
      if (result.ok && hostOf(result.url) === domain) pages.push({ url: result.url.href, html: result.html });
    }

    const identified = pages.some((page) =>
      confirmSite({ companyName: company.name, companyNumber: company.company_number ?? '', postcodeRaw: company.postcode, html: page.html }) !== null,
    );
    if (!identified) continue;

    const emails = pages.flatMap((page) => extractSiteEmails(page.html, page.url, domain));
    if (emails.length === 0) continue;
    const mxStatus = await deps.checkMx(domain);
    for (const item of emails) findings.push({ email: item.email, kind: item.kind, sourceUrl: item.sourcePageUrl, mxStatus });
  }
  return pickReviewEmail(findings);
}
