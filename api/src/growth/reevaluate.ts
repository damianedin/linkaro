import { promises as dns } from 'node:dns';
import type pg from 'pg';
import type { FetchFailureInfo, PageFetcher } from '../enrichment/fetcher.js';
import { evaluatePrefilter, type PrefilterStatus } from './prefilter.js';
import { domainCandidates } from './name-variants.js';
import { resolveSite, type ResolverDeps } from './site-resolver.js';
import { upsertFinding } from './findings-store.js';
import type { EvidenceCategory } from './evidence-scorer.js';

/**
 * Growth v2: ponowna ocena istniejących kandydatów BEZ nowego discovery i BEZ Brave.
 *
 * Tryby:
 *  - offline (domyślnie): tylko dane zapisane w bazie – znane adresy (email_review, findings), wspólne adresy,
 *    warianty domen z nazwy. Zero połączeń sieciowych.
 *  - fetch (opcja): DNS + pobranie stron znanych adresów i wariantów domen (robots.txt, limit tempa). Nadal bez Brave.
 *  - apply (opcja, tylko baza mala_test*): zapis findingów i wyniku filtra. Statusy kandydatów NIGDY nie są zmieniane.
 */

export const REEVALUATE_STATUSES = ['unconfirmed_site', 'no_email', 'no_site', 'pending', 'needs_review'] as const;

export interface CandidateForReevaluation {
  id: string;
  name: string;
  company_number: string | null;
  postcode: string | null;
  city: string | null;
  address_line: string | null;
  status: string;
  known_urls: string[];
  shared_address_count: number;
}

export interface ReevaluationRow {
  id: string;
  name: string;
  status: string;
  prefilter: PrefilterStatus;
  prefilterReasons: string[];
  knownUrls: number;
  domainGuesses: number;
  /** Ocena po pobraniu stron (tylko z --fetch). */
  category: EvidenceCategory | null;
  domain: string | null;
  /** Adres z dowodem, punkty, dowody twarde i źródło (tylko z --fetch). */
  url?: string | null;
  score?: number | null;
  hardEvidence?: string[];
  source?: string | null;
  /** Płatne zapytania zużyte na tego kandydata (zawsze 0 w ponownej ocenie – bez Brave). */
  costUnits?: number;
  /** Gdzie trafiłby kandydat (propozycja; bez zmiany statusu). */
  proposal: 'recoverable_confirmed' | 'review_probable' | 'review_weak' | 'needs_fetch' | 'needs_paid_search' | 'deprioritized' | 'no_change';
  reason: string;
}

export interface ReevaluationSummary {
  total: number;
  byStatus: Record<string, number>;
  byProposal: Record<string, number>;
  byPrefilter: Record<string, number>;
  withKnownUrl: number;
  rows: ReevaluationRow[];
  mode: 'offline' | 'fetch';
  applied: boolean;
}

export async function hasFindingsTable(db: pg.Pool): Promise<boolean> {
  const result = await db.query<{ ok: boolean }>(`SELECT to_regclass('public.candidate_site_findings') IS NOT NULL AS ok`);
  return result.rows[0]?.ok === true;
}

export async function loadCandidates(db: pg.Pool, limit: number, statuses: readonly string[] = REEVALUATE_STATUSES): Promise<CandidateForReevaluation[]> {
  const findings = await hasFindingsTable(db);
  const hasAddressLine = (await db.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'discovery_candidates' AND column_name = 'address_line') AS ok`,
  )).rows[0]?.ok === true;
  const result = await db.query<CandidateForReevaluation>(
    `WITH addr AS (
       SELECT upper(replace(postcode, ' ', '')) AS pc, count(*) AS n FROM (
         SELECT postcode FROM discovery_candidates WHERE postcode IS NOT NULL
         UNION ALL SELECT postcode FROM companies WHERE postcode IS NOT NULL) x
       GROUP BY 1)
     SELECT c.id, c.name, c.company_number, c.postcode, c.city, ${hasAddressLine ? 'c.address_line' : 'NULL::text AS address_line'}, c.status,
            coalesce(array_remove(array_cat(
              coalesce((SELECT array_agg(DISTINCT r.source_url) FROM email_review r WHERE r.candidate_id = c.id AND r.source_url IS NOT NULL), '{}'),
              ${findings ? `coalesce((SELECT array_agg(DISTINCT f.url) FROM candidate_site_findings f WHERE f.candidate_id = c.id AND f.level <> 'reject'), '{}')` : `'{}'::text[]`}
            ), NULL), '{}') AS known_urls,
            greatest(coalesce(a.n, 1) - 1, 0)::int AS shared_address_count
       FROM discovery_candidates c
       LEFT JOIN addr a ON a.pc = upper(replace(c.postcode, ' ', ''))
      WHERE c.status = ANY($1)
      ORDER BY c.status, c.created_at
      LIMIT $2`,
    [statuses.filter((status) => (REEVALUATE_STATUSES as readonly string[]).includes(status)), limit],
  );
  return result.rows;
}

function proposalFor(category: EvidenceCategory | null, row: Omit<ReevaluationRow, 'proposal' | 'reason' | 'category' | 'domain'>, fetched: boolean): Pick<ReevaluationRow, 'proposal' | 'reason'> {
  if (category === 'CONFIRMED') return { proposal: 'recoverable_confirmed', reason: 'strona potwierdzona twardym dowodem – możliwy e-mail z domeny' };
  if (category === 'PROBABLE') return { proposal: 'review_probable', reason: 'prawdopodobna strona – decyzja człowieka' };
  if (category === 'REVIEW') return { proposal: 'review_weak', reason: 'słabe sygnały – zapis dowodów, bez użycia' };
  if (row.prefilter === 'deprioritize') return { proposal: 'deprioritized', reason: `filtr wstępny: ${row.prefilterReasons.join(', ')}` };
  if (!fetched && (row.knownUrls > 0 || row.domainGuesses > 0)) {
    return { proposal: 'needs_fetch', reason: row.knownUrls > 0 ? 'zapisany adres do ponownego sprawdzenia (bez Brave)' : 'warianty domen z nazwy do sprawdzenia DNS' };
  }
  if (row.status === 'no_site' || row.status === 'pending') return { proposal: 'needs_paid_search', reason: 'brak darmowych tropów – tylko Brave (wymaga zgody)' };
  return { proposal: 'no_change', reason: 'brak nowych dowodów' };
}

export interface ReevaluateOptions {
  limit: number;
  fetcher?: PageFetcher | null;
  apply?: boolean;
  /** Nazwa bazy: zapis dozwolony wyłącznie dla mala_test*. */
  databaseName: string;
  now?: Date;
  /** Podzbiór statusów (domyślnie wszystkie z REEVALUATE_STATUSES). */
  statuses?: readonly string[];
  /** Wstrzykiwane w testach, aby nie wykonywać zapytań DNS. */
  hasDns?: (host: string) => Promise<boolean>;
}

/**
 * Typowe podstrony, na których firmy podają dane rejestrowe i kontaktowe.
 * Każda jest opcjonalna: brak strony (404, robots.txt, błąd) po prostu ją pomija.
 * /information, /legal, /terms dodane po przypadku Example and Hall (numer SC tylko na /information).
 */
/** Wynik pobrania stron: strony, które się udały, oraz przyczyna błędu strony głównej (gdy jej nie pobrano). */
export interface PageFetchOutcome {
  pages: { url: string; html: string }[];
  homeFailure: FetchFailureInfo | null;
}

/** Pobiera stronę główną i podstrony dowodowe; zwraca też rzeczywistą przyczynę błędu strony głównej z fetchera. */
export async function fetchSitePages(fetcher: PageFetcher, home: string, extraPaths: readonly string[]): Promise<PageFetchOutcome> {
  const pages: { url: string; html: string }[] = [];
  let homeFailure: FetchFailureInfo | null = null;
  const base = new URL(home);
  // Ścieżki znanych adresów zaraz po stronie głównej: tam był wcześniej dowód.
  const known = extraPaths.filter((p) => p !== '/' && !EVIDENCE_PATHS.includes(p));
  for (const path of ['/', ...known, ...EVIDENCE_PATHS]) {
    const result = await fetcher.fetchHtml(new URL(path, base));
    if (result.ok) pages.push({ url: result.url.toString(), html: result.html });
    if (path === '/' && !result.ok) {
      homeFailure = { reason: result.reason, ...(result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }) };
      break;
    }
  }
  return { pages, homeFailure };
}

export const EVIDENCE_PATHS: readonly string[] = [
  '/contact',
  '/contact-us',
  '/about',
  '/privacy',
  '/privacy-policy',
  '/information',
  '/legal',
  '/terms',
];

export function fetcherDeps(fetcher: PageFetcher, hasDns?: (host: string) => Promise<boolean>): ResolverDeps {
  return {
    hasDns: hasDns ?? (async (host: string) => {
      try {
        const records = await dns.resolve4(host);
        return records.length > 0;
      } catch {
        return false;
      }
    }),
    fetchPages: async (home, extraPaths) => (await fetchSitePages(fetcher, home, extraPaths)).pages,
  };
}

export async function reevaluateCandidates(db: pg.Pool, options: ReevaluateOptions): Promise<ReevaluationSummary> {
  if (options.apply && !/^mala_test[a-z0-9_]*$/.test(options.databaseName)) {
    throw new Error(`Zapis (--apply) dozwolony tylko na bazie testowej mala_test*, nie na ${options.databaseName}`);
  }
  const canStore = options.apply === true && (await hasFindingsTable(db));
  if (options.apply && !canStore) throw new Error('Brak tabeli candidate_site_findings (migracja 018) – zapis niemożliwy');

  const candidates = await loadCandidates(db, options.limit, options.statuses);
  const deps = options.fetcher ? fetcherDeps(options.fetcher, options.hasDns) : {};
  const rows: ReevaluationRow[] = [];

  for (const candidate of candidates) {
    const prefilter = evaluatePrefilter({ sharedAddressCount: candidate.shared_address_count, hasKnownUrl: candidate.known_urls.length > 0, now: options.now });
    const base = {
      id: candidate.id,
      name: candidate.name,
      status: candidate.status,
      prefilter: prefilter.status,
      prefilterReasons: prefilter.reasons.map((reason) => reason.code),
      knownUrls: candidate.known_urls.length,
      domainGuesses: domainCandidates(candidate.name).length,
    };
    let category: EvidenceCategory | null = null;
    let domain: string | null = null;
    let detail: Pick<ReevaluationRow, 'url' | 'score' | 'hardEvidence' | 'source' | 'costUnits'> = {};
    if (options.fetcher) {
      const result = await resolveSite(
        {
          company: { name: candidate.name, companyNumber: candidate.company_number, postcode: candidate.postcode, city: candidate.city, addressLine: candidate.address_line },
          subjectId: candidate.id,
          knownUrls: candidate.known_urls,
          allowPaidSearch: false,
        },
        deps,
      );
      category = result.best?.evidence.category ?? null;
      domain = result.best?.domain ?? null;
      detail = {
        url: result.best?.url ?? null,
        score: result.best?.evidence.score ?? null,
        hardEvidence: result.best?.evidence.hardEvidence ?? [],
        source: result.best?.source ?? null,
        costUnits: result.attempts.reduce((sum, attempt) => sum + attempt.costUnits, 0),
      };
      if (canStore) for (const finding of result.findings) await upsertFinding(db, { candidateId: candidate.id }, finding);
    }
    if (canStore) {
      await db.query(
        `UPDATE discovery_candidates SET prefilter_status = $2, prefilter_reasons = $3, prefilter_checked_at = now() WHERE id = $1`,
        [candidate.id, prefilter.status, JSON.stringify(prefilter.reasons)],
      );
    }
    rows.push({ ...base, category, domain, ...detail, ...proposalFor(category, base, Boolean(options.fetcher)) });
  }

  const count = (key: (row: ReevaluationRow) => string) =>
    rows.reduce<Record<string, number>>((acc, row) => ({ ...acc, [key(row)]: (acc[key(row)] ?? 0) + 1 }), {});
  return {
    total: rows.length,
    byStatus: count((row) => row.status),
    byProposal: count((row) => row.proposal),
    byPrefilter: count((row) => row.prefilter),
    withKnownUrl: rows.filter((row) => row.knownUrls > 0).length,
    rows,
    mode: options.fetcher ? 'fetch' : 'offline',
    applied: canStore,
  };
}
