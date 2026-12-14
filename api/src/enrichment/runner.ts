import type pg from 'pg';
import { pickFacebookUrl } from '../facebook.js';
import { resolveMx } from 'node:dns/promises';
import { extractSiteEmails, type EmailCandidate } from './email-extract.js';
import type { PageFetcher } from './fetcher.js';
import type { OsmLookup } from './osm-source.js';
import { planCompanyUpdate, type EmailFinding, type SiteFinding } from './plan.js';
import { manualFieldsOf, respectManualOverrides } from '../manual-edit.js';
import { SearchHaltedError, type WebSearchProvider } from './search.js';
import { buildSearchQuery, rankSearchUrls } from './search-query.js';
import {
  candidateHosts,
  confirmSite,
  isBlockedSiteHost,
  selectContactUrls,
  type SiteConfirmation,
  type SiteConfirmationInput,
  type SiteEvidence,
} from './website-match.js';

export const MAX_ATTEMPTS = 3;
/** Rezerwacja zadania na czas przetwarzania; po jej upływie zadanie może zostać ponowione. */
const LEASE_MINUTES = 20;
export const BACKOFF_BASE_MINUTES = 30;

export type MxStatus = 'ok' | 'missing' | 'unknown';

export interface EnrichmentDeps {
  pool: pg.Pool;
  fetcher: PageFetcher;
  search: WebSearchProvider | null;
  checkMx: (domain: string) => Promise<MxStatus>;
  /** Darmowe źródło adresów WWW (OpenStreetMap). Brak = tylko wyszukiwarka i domeny z nazwy. */
  osm?: OsmLookup | null;
}

export interface BatchSummary {
  claimed: number;
  websitesConfirmed: number;
  emailsStored: number;
  failed: number;
  hasMore: boolean;
}

/**
 * Zapytanie kolejki. Zakres: Companies House oraz firmy dodane ręcznie (source `manual`).
 * Dane fixture i legacy_base nie są wzbogacane. Firmy ręczne przechodzą te same reguły potwierdzania co CH.
 */
export const CLAIM_SQL = `
UPDATE companies
   SET enrichment_next_at = now() + make_interval(mins => $2::int), updated_at = now()
 WHERE id IN (
   SELECT id FROM companies
    WHERE source_code IN ('companies_house', 'manual')
      AND enrichment_status = 'pending'
      AND enrichment_next_at <= now()
    ORDER BY enrichment_next_at, id
    FOR UPDATE SKIP LOCKED
    LIMIT $1)
RETURNING id, name, city, company_number, postcode, website, domain, email, enrichment_attempts`;

/** Ile firm czeka TERAZ (termin próby minął). Zaplanowane ponowienia nie podtrzymują pętli n8n. */
export const PENDING_COUNT_SQL = `
SELECT count(*)::int AS n FROM companies
 WHERE source_code IN ('companies_house', 'manual')
   AND enrichment_status = 'pending'
   AND enrichment_next_at <= now()`;

export interface ClaimedCompany {
  id: string;
  name: string;
  city: string | null;
  company_number: string | null;
  postcode: string | null;
  website: string | null;
  domain: string | null;
  email: string | null;
  enrichment_attempts: number;
}

/** Podstrona sprawdzona dla firmy (ta sama domena) wraz z treścią, z której pochodzą dowody i e-maile. */
interface SitePage {
  url: string;
  html: string;
}

export interface SiteResult {
  site: SiteFinding & {
    method: 'domain_guess' | 'search_provider';
    pages: SitePage[];
    evidence: SiteEvidence & { checkedPages: string[] };
  };
}

/** Separator między podstronami przed potwierdzeniem: numer i nazwa mogą leżeć na różnych podstronach tej samej domeny. */
const PAGE_SEPARATOR = '\n';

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

/** Szuka oficjalnej strony: najpierw istniejący adres (jeśli jest), potem wyszukiwarka (opcjonalnie), na końcu domeny z nazwy. */
export async function findSite(company: ClaimedCompany, deps: EnrichmentDeps): Promise<SiteResult | null> {
  const candidates: Array<{ url: string; method: 'domain_guess' | 'search_provider'; guessed: boolean }> = [];
  if (company.website) {
    candidates.push({ url: company.website, method: 'domain_guess', guessed: false });
  } else {
    if (deps.search) {
      const query = buildSearchQuery(company);
      try {
        const links = await deps.search.search(query.text, 5, { excludeDomains: query.excludeDomains, usage: { subjectId: company.id, kind: 'site_search' } });
        for (const link of rankSearchUrls(links, company)) candidates.push({ url: link, method: 'search_provider', guessed: false });
      } catch {
        // Błąd wyszukiwarki nie blokuje dopasowania po domenie; kandydaci z nazwy nadal są sprawdzane.
      }
    }
    if (deps.osm) {
      // Darmowe źródło OSM: adres z rekordu firmy o tej samej nazwie i lokalizacji. Potwierdza go dopiero treść strony.
      const osmUrls = await deps.osm.websitesFor({ name: company.name, city: company.city, postcode: company.postcode });
      for (const url of osmUrls) candidates.push({ url, method: 'search_provider', guessed: false });
    }
    // Domeny z samej nazwy są zgadywaniem: treść strony może co najwyżej dać „probable”, nigdy „confirmed”.
    for (const host of candidateHosts(company.name)) candidates.push({ url: host, method: 'domain_guess', guessed: true });
  }

  let best: SiteResult | null = null;
  const tried = new Set<string>();
  for (const candidate of candidates) {
    const home = homeUrlOf(candidate.url);
    if (!home || tried.has(home.hostname) || isBlockedSiteHost(home.hostname)) continue;
    tried.add(home.hostname);

    const homeResult = await deps.fetcher.fetchHtml(home);
    if (!homeResult.ok || isBlockedSiteHost(homeResult.url.hostname)) continue;
    const pages = await fetchSitePages(homeResult, deps);
    const confirmation = confirmPages(pages, {
      companyName: company.name,
      companyNumber: company.company_number ?? '',
      postcodeRaw: company.postcode,
    });
    if (!confirmation) continue;

    const level = candidate.guessed && confirmation.level === 'confirmed' ? 'probable' : confirmation.level;
    const found: SiteResult = {
      site: {
        url: homeResult.url.href,
        domain: hostOf(homeResult.url),
        level,
        method: candidate.method,
        pages,
        evidence: { ...confirmation.evidence, checkedPages: pages.map((page) => page.url) },
      },
    };
    if (level === 'confirmed') return found;
    best ??= found;
  }
  return best;
}

/**
 * Najpierw dowód z jednej podstrony (numer obok nazwy), a dopiero potem z połączonego tekstu (np. nazwa na stronie
 * głównej i kod pocztowy na kontaktowej). Dzięki temu numer z jednej strony nie łączy się z nazwą z drugiej.
 */
function confirmPages(pages: SitePage[], input: Omit<SiteConfirmationInput, 'html'>): SiteConfirmation | null {
  const single = pages
    .map((page) => confirmSite({ ...input, html: page.html }))
    .find((confirmation) => confirmation?.level === 'confirmed');
  return single ?? confirmSite({ ...input, html: pages.map((page) => page.html).join(PAGE_SEPARATOR) });
}

/** Ten sam dokument pod `/contact` i `/contact/` to jedna podstrona; klucz ignoruje końcowy ukośnik i fragment. */
function pageKey(href: string): string {
  return href.replace(/#.*$/, '').replace(/\/+$/, '');
}

/** Strona główna oraz do kilku podstron kontaktowych i „o nas” tej samej domeny. Brak podstrony nie przerywa sprawdzenia. */
async function fetchSitePages(home: { url: URL; html: string }, deps: EnrichmentDeps): Promise<SitePage[]> {
  const domain = hostOf(home.url);
  const pages: SitePage[] = [{ url: home.url.href, html: home.html }];
  const seen = new Set<string>([pageKey(home.url.href)]);
  for (const contactUrl of selectContactUrls(home.html, home.url)) {
    const result = await deps.fetcher.fetchHtml(contactUrl);
    if (!result.ok || hostOf(result.url) !== domain) continue;
    const key = pageKey(result.url.href);
    if (seen.has(key)) continue;
    seen.add(key);
    pages.push({ url: result.url.href, html: result.html });
  }
  return pages;
}

/** Strona FB z podstron strony WWW, tylko gdy strona jest potwierdzona (zgadnięta domena może należeć do innej firmy). */
export function collectFacebook(site: SiteResult['site'] | null): string | null {
  if (!site || site.level !== 'confirmed') return null;
  return pickFacebookUrl(site.pages.map((page) => page.html));
}

/** E-maile wyłącznie z podstron potwierdzonej strony; adres musi należeć do jej domeny (filtr w extractSiteEmails). */
export function collectEmails(site: SiteResult['site']): EmailCandidate[] {
  const byEmail = new Map<string, EmailCandidate>();
  for (const page of site.pages) {
    for (const candidate of extractSiteEmails(page.html, page.url, site.domain)) {
      if (!byEmail.has(candidate.email)) byEmail.set(candidate.email, candidate);
    }
  }
  return [...byEmail.values()];
}

async function persistOutcome(
  pool: pg.Pool,
  company: ClaimedCompany,
  site: SiteResult['site'] | null,
  candidates: EmailCandidate[],
  mxByDomain: Map<string, MxStatus>,
  retrievedAt: Date,
): Promise<{ emailsStored: number; plan: ReturnType<typeof planCompanyUpdate> }> {
  const matchLevel = site?.level === 'confirmed' ? 'strong' : 'medium';
  const findings: EmailFinding[] = candidates.map((c) => ({
    email: c.email,
    kind: c.kind,
    sourcePageUrl: c.sourcePageUrl,
    mxStatus: mxByDomain.get(c.email.slice(c.email.lastIndexOf('@') + 1)) ?? 'unknown',
  }));

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query<{ website: string | null; domain: string | null; email: string | null }>(
      'SELECT website, domain, email FROM companies WHERE id = $1 FOR UPDATE',
      [company.id],
    );
    const state = current.rows[0] ?? { website: null, domain: null, email: null };
    // Human override: pola poprawione ręcznie w Company 360 nie są nadpisywane (konflikt w historii zamiast zapisu).
    const guarded = respectManualOverrides(planCompanyUpdate(state, site, findings), await manualFieldsOf(client, company.id), state);
    const plan = guarded.plan;

    if (site) {
      await client.query(
        `INSERT INTO company_websites (company_id, url, domain, method, confirmation, evidence, retrieved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (company_id, domain) DO NOTHING`,
        [company.id, site.url, site.domain, site.method, site.level, JSON.stringify(site.evidence), retrievedAt],
      );
    }

    let emailsStored = 0;
    for (const candidate of candidates) {
      const finding = findings.find((f) => f.email === candidate.email && f.sourcePageUrl === candidate.sourcePageUrl);
      const inserted = await client.query(
        `INSERT INTO company_emails
           (company_id, email, source_page_url, retrieved_at, kind, syntax_ok, mx_status, domain_match, match_level)
         VALUES ($1, $2, $3, $4, $5, true, $6, 'site_domain', $7)
         ON CONFLICT (company_id, email, source_page_url) DO NOTHING`,
        [company.id, candidate.email, candidate.sourcePageUrl, retrievedAt, candidate.kind, finding?.mxStatus ?? 'unknown', matchLevel],
      );
      emailsStored += inserted.rowCount ?? 0;
    }

    const sets: string[] = [
      "enrichment_status = 'done'",
      'enrichment_attempts = 0',
      'enrichment_last_error = NULL',
      'enrichment_next_at = now()',
      // Parametry $1/$2 muszą wystąpić w zapytaniu także wtedy, gdy status strony zostaje (ręczna strona do weryfikacji).
      guarded.keepWebsiteStatus ? 'website_status = CASE WHEN true THEN website_status ELSE $1::text END' : 'website_status = $1',
      guarded.keepWebsiteStatus ? 'website_retrieved_at = CASE WHEN true THEN website_retrieved_at ELSE $2::timestamptz END' : 'website_retrieved_at = $2',
      'updated_at = now()',
    ];
    const params: unknown[] = [plan.websiteStatus, retrievedAt];
    const push = (fragment: string, value: unknown) => {
      params.push(value);
      sets.push(fragment.replace('?', `$${params.length}`));
    };
    if (plan.setWebsite) {
      push('website = ?', plan.setWebsite.website);
      push('domain = ?', plan.setWebsite.domain);
      push('website_source_url = ?', plan.setWebsite.website);
    }
    if (plan.setDomain) push('domain = ?', plan.setDomain);
    // Strona FB tylko uzupełniana: wartość z CSV lub wpisana ręcznie nie jest nadpisywana.
    const facebookUrl = guarded.skipFacebook ? null : collectFacebook(site);
    if (facebookUrl) push('facebook_url = COALESCE(facebook_url, ?)', facebookUrl);
    if (plan.setEmail) {
      push('email = ?', plan.setEmail.email);
      push('email_source_url = ?', plan.setEmail.sourcePageUrl);
      push('email_retrieved_at = ?', retrievedAt);
    }
    await client.query(`UPDATE companies SET ${sets.join(', ')} WHERE id = $${params.length + 1}`, [
      ...params,
      company.id,
    ]);

    if (plan.setWebsite) await recordHistory(client, company.id, 'website', 'set', null, plan.setWebsite.website, site?.url ?? null, retrievedAt);
    if (plan.setDomain) await recordHistory(client, company.id, 'domain', 'set', null, plan.setDomain, site?.url ?? null, retrievedAt);
    if (plan.setEmail) await recordHistory(client, company.id, 'email', 'set', null, plan.setEmail.email, plan.setEmail.sourcePageUrl, retrievedAt);
    for (const conflict of plan.conflicts) {
      await recordHistory(client, company.id, conflict.field, 'conflict', conflict.existing, conflict.incoming, conflict.sourceUrl, retrievedAt);
    }
    await client.query(
      `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('enrichment', 'enrichment_completed', $1, $2)`,
      [company.id, JSON.stringify({ website_status: plan.websiteStatus, emails_stored: emailsStored, conflicts: plan.conflicts.length, facebook_found: facebookUrl !== null })],
    );
    await client.query('COMMIT');
    return { emailsStored, plan };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function recordHistory(
  client: pg.PoolClient,
  companyId: string,
  field: 'website' | 'email' | 'domain',
  action: 'set' | 'conflict',
  oldValue: string | null,
  newValue: string,
  sourceUrl: string | null,
  retrievedAt: Date,
): Promise<void> {
  await client.query(
    `INSERT INTO company_contact_history (company_id, field, action, old_value, new_value, source_url, retrieved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [companyId, field, action, oldValue, newValue, sourceUrl, retrievedAt],
  );
}

async function markFailed(pool: pg.Pool, companyId: string, message: string): Promise<void> {
  await pool.query(
    `UPDATE companies
        SET enrichment_attempts = enrichment_attempts + 1,
            enrichment_last_error = $2,
            enrichment_status = CASE WHEN enrichment_attempts + 1 >= $3 THEN 'failed' ELSE 'pending' END,
            enrichment_next_at = now() + make_interval(mins => $4::int * (2 ^ enrichment_attempts)::int),
            updated_at = now()
      WHERE id = $1`,
    [companyId, message.slice(0, 500), MAX_ATTEMPTS, BACKOFF_BASE_MINUTES],
  );
}

/**
 * Limit wyszukiwarki sprawdzany raz na przebieg (wywołuje route, przed partiami). Gdy wyszukiwanie zatrzymane,
 * przebieg działa tylko po domenach z nazwy (bez kosztów). `deps.search` w partiach musi pochodzić z tej funkcji.
 */
export async function prepareSearch(search: WebSearchProvider | null): Promise<WebSearchProvider | null> {
  if (!search) return null;
  try {
    await search.beginBatch();
    return search;
  } catch (error) {
    if (!(error instanceof SearchHaltedError)) throw error;
    return null;
  }
}

/** Przetwarza partię firm z kolejki: strona WWW → kontakt → e-maile → MX → PostgreSQL. Każda firma osobno. */
export async function runEnrichmentBatch(deps: EnrichmentDeps, batchSize: number): Promise<BatchSummary> {

  const claimed = await deps.pool.query<ClaimedCompany>(CLAIM_SQL, [batchSize, LEASE_MINUTES]);
  const summary: BatchSummary = { claimed: claimed.rowCount ?? 0, websitesConfirmed: 0, emailsStored: 0, failed: 0, hasMore: false };

  for (const company of claimed.rows) {
    try {
      const found = await findSite(company, deps);
      let candidates: EmailCandidate[] = [];
      const mxByDomain = new Map<string, MxStatus>();
      // E-maile tylko z potwierdzonej strony (numer rejestrowy na stronie). „probable” idzie do ręcznej weryfikacji.
      if (found?.site.level === 'confirmed') {
        candidates = collectEmails(found.site);
        for (const candidate of candidates) {
          const domain = candidate.email.slice(candidate.email.lastIndexOf('@') + 1);
          if (!mxByDomain.has(domain)) mxByDomain.set(domain, await deps.checkMx(domain));
        }
      }
      const { emailsStored } = await persistOutcome(deps.pool, company, found?.site ?? null, candidates, mxByDomain, new Date());
      if (found?.site.level === 'confirmed') summary.websitesConfirmed += 1;
      summary.emailsStored += emailsStored;
    } catch (error) {
      summary.failed += 1;
      await markFailed(deps.pool, company.id, error instanceof Error ? error.message : 'Nieznany błąd');
    }
  }

  const remaining = await deps.pool.query<{ n: number }>(PENDING_COUNT_SQL);
  summary.hasMore = (remaining.rows[0]?.n ?? 0) > 0;
  return summary;
}

/** Sprawdzenie rekordu MX (bez połączenia SMTP i bez żadnej wiadomości). */
export async function checkMxRecords(domain: string, timeoutMs = 5_000): Promise<MxStatus> {
  try {
    const records = await Promise.race([
      resolveMx(domain),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs).unref()),
    ]);
    return records.length > 0 ? 'ok' : 'missing';
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === 'ENOTFOUND' || code === 'ENODATA' ? 'missing' : 'unknown';
  }
}
