import { scoreEvidence, type EvidenceResult, type FindingSource, type ScoringCompany, type ScoringPage } from './evidence-scorer.js';
import { domainCandidates } from './name-variants.js';
import type { SearchUsageContext } from './search-usage-ledger.js';

/**
 * Growth v2: ekonomiczna kolejność źródeł strony WWW. Każde kolejne źródło tylko wtedy, gdy poprzednie nie dało CONFIRMED.
 *
 *   1. known        – zapisane wcześniej adresy (findings, email_review, companies.website) – bez kosztu,
 *   2. osm          – OpenStreetMap (darmowe, z limitem grzecznościowym),
 *   3. domain_guess – bezpieczne warianty domen z nazwy, tylko po pozytywnym DNS (bez wyszukiwarki),
 *   4. brave        – płatne wyszukiwanie, wyłącznie gdy filtr wstępny pozwala i jest dostawca,
 *   5. future_meta  – Facebook Graph API (oficjalne) – tylko specyfikacja, brak implementacji.
 *
 * Moduł jest czysty: sieć, DNS i wyszukiwarka są wstrzykiwane, więc testy i dry-run nie wykonują żadnych połączeń.
 */

export interface ResolverDeps {
  /**
   * Pobiera stronę główną, standardowe podstrony (kontakt, o nas, prywatność) ORAZ podane ścieżki tej samej domeny –
   * np. `/information` ze znanego adresu, na którym wcześniej widziano dowód (np. numer rejestrowy).
   */
  fetchPages?: (homeUrl: string, extraPaths: readonly string[]) => Promise<ScoringPage[]>;
  /** Czy domena ma rekord A/AAAA (bez pobierania strony). */
  hasDns?: (host: string) => Promise<boolean>;
  osm?: (company: ScoringCompany) => Promise<string[]>;
  /** Płatne wyszukiwanie (Brave). Wywoływane najwyżej raz na firmę. */
  search?: (query: string, context: SearchUsageContext) => Promise<string[]>;
  /** Adresy WWW z oficjalnych profili firm (Meta Graph API) – adapter `growth/meta-adapter.ts`; domyślnie brak. */
  meta?: (company: ScoringCompany) => Promise<string[]>;
  /** Zegar (testy). */
  now?: () => Date;
}

export interface ResolverInput {
  company: ScoringCompany;
  subjectId: string;
  knownUrls: readonly string[];
  allowPaidSearch: boolean;
  /** Ile zgadywanych domen sprawdzić (DNS + pobranie). */
  maxGuesses?: number;
}

export interface ResolvedFinding {
  url: string;
  domain: string;
  source: FindingSource;
  evidence: EvidenceResult;
  /** Kiedy strona została oceniona (ISO). */
  checkedAt?: string;
  /** Koszt źródła, z którego pochodzi adres (płatne zapytania; 0 dla źródeł darmowych). */
  costUnits?: number;
}

/** Jedna próba źródła: do kosztów, statystyk źródeł i panelu kontrolnego. */
export interface SourceAttempt {
  source: FindingSource;
  startedAt: string;
  durationMs: number;
  /** Ile adresów (domen) dało źródło. */
  candidates: number;
  /** Ile domen faktycznie oceniono (pobrano strony). */
  evaluated: number;
  /** Płatne zapytania (Brave) wykonane w tej próbie. */
  costUnits: number;
  best: EvidenceResult['category'] | null;
  error?: string;
}

export interface ResolverResult {
  best: ResolvedFinding | null;
  findings: ResolvedFinding[];
  /** Źródła faktycznie użyte (do statystyk kosztu). */
  sourcesUsed: FindingSource[];
  paidSearches: number;
  skipped: string[];
  attempts: SourceAttempt[];
}

const RANK: Record<EvidenceResult['category'], number> = { CONFIRMED: 3, PROBABLE: 2, REVIEW: 1, REJECT: 0 };

export function hostOf(raw: string): string | null {
  // Inny schemat niż http(s) (mailto:, javascript:, tel:, ftp:) nie jest adresem strony – bez tego „mailto:user20@treybren.fictional” dawało „b.co”.
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) return null;
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  } catch {
    return null;
  }
}

/** Ścieżka adresu bez końcowego „/” (strona główna = „/”). */
export function pathOf(raw: string): string {
  try {
    const path = new URL(raw.includes('://') ? raw : `https://${raw}`).pathname.replace(/\/+$/, '');
    return path === '' ? '/' : path;
  } catch {
    return '/';
  }
}

function better(a: ResolvedFinding | null, b: ResolvedFinding): boolean {
  if (!a) return true;
  const rank = RANK[b.evidence.category] - RANK[a.evidence.category];
  return rank > 0 || (rank === 0 && b.evidence.score > a.evidence.score);
}

export function buildPaidQuery(company: ScoringCompany): string {
  const city = company.city?.split(',')[0]?.trim();
  return [`"${company.name.replace(/"/g, '')}"`, city, company.postcode].filter((part) => part && part.length > 0).join(' ');
}

export async function resolveSite(input: ResolverInput, deps: ResolverDeps): Promise<ResolverResult> {
  const findings: ResolvedFinding[] = [];
  const sourcesUsed: FindingSource[] = [];
  const skipped: string[] = [];
  const attempts: SourceAttempt[] = [];
  const seen = new Set<string>();
  let best: ResolvedFinding | null = null;
  let paidSearches = 0;
  const now = deps.now ?? (() => new Date());
  const result = (): ResolverResult => ({ best, findings, sourcesUsed, paidSearches, skipped, attempts });

  const evaluate = async (urls: readonly string[], source: FindingSource, costUnits: number): Promise<{ confirmed: boolean; evaluated: number }> => {
    if (!deps.fetchPages) {
      skipped.push(`${source}:no_fetcher`);
      return { confirmed: false, evaluated: 0 };
    }
    if (!sourcesUsed.includes(source)) sourcesUsed.push(source);
    // Grupowanie po domenie z zachowaniem kolejności i ŚCIEŻEK znanych adresów (dowód bywa na podstronie).
    const byHost = new Map<string, string[]>();
    for (const raw of urls) {
      const host = hostOf(raw);
      if (!host || seen.has(host)) continue;
      const paths = byHost.get(host) ?? [];
      const path = pathOf(raw);
      if (path !== '/' && !paths.includes(path)) paths.push(path);
      byHost.set(host, paths);
    }
    let evaluated = 0;
    for (const [host, extraPaths] of byHost) {
      // Domena mogła zostać już oceniona jako cel przekierowania innego wariantu w tej samej pętli.
      if (seen.has(host)) continue;
      seen.add(host);
      let pages: ScoringPage[];
      try {
        pages = await deps.fetchPages(`https://${host}/`, extraPaths.slice(0, 5));
      } catch {
        pages = [];
      }
      if (pages.length === 0) continue;
      // Przekierowanie na inną domenę (np. Example Raines.com → qras.co): oceniana i zapisywana jest domena DOCELOWA,
      // a ta sama domena docelowa z kilku wariantów liczy się raz (bez duplikatów i bez punktów za nazwę domeny źródłowej).
      const finalHost = hostOf(pages[0]!.url) ?? host;
      if (finalHost !== host) {
        if (seen.has(finalHost)) continue;
        seen.add(finalHost);
      }
      evaluated += 1;
      const evidence = scoreEvidence({ company: input.company, domain: finalHost, pages, source });
      // Zapisywany adres: znana podstrona z dowodem (jeśli pobrana), inaczej strona główna – ścieżka nie ginie przy ponownej ocenie.
      const knownPage = pages.find((page) => extraPaths.includes(pathOf(page.url)));
      const finding: ResolvedFinding = { url: (knownPage ?? pages[0]!).url, domain: finalHost, source, evidence, checkedAt: now().toISOString(), costUnits };
      findings.push(finding);
      if (better(best, finding)) best = finding;
      if (evidence.category === 'CONFIRMED') return { confirmed: true, evaluated };
    }
    return { confirmed: false, evaluated };
  };

  /** Uruchamia jedno źródło i zapisuje próbę (czas, liczba adresów, koszt, najlepszy wynik). */
  const attempt = async (source: FindingSource, costUnits: number, collect: () => Promise<string[]>): Promise<boolean> => {
    const started = now();
    const clock = Date.now();
    let urls: string[] = [];
    let error: string | undefined;
    try {
      urls = await collect();
    } catch (cause) {
      error = cause instanceof Error ? cause.message.slice(0, 200) : 'error';
      skipped.push(`${source}:error`);
    }
    const before = findings.length;
    const outcome = urls.length > 0 ? await evaluate(urls, source, costUnits) : { confirmed: false, evaluated: 0 };
    const mine = findings.slice(before);
    const top = mine.reduce<ResolvedFinding | null>((acc, finding) => (better(acc, finding) ? finding : acc), null);
    attempts.push({
      source,
      startedAt: started.toISOString(),
      durationMs: Date.now() - clock,
      candidates: new Set(urls.map((url) => hostOf(url)).filter(Boolean)).size,
      evaluated: outcome.evaluated,
      costUnits,
      best: top?.evidence.category ?? null,
      ...(error ? { error } : {}),
    });
    return outcome.confirmed;
  };

  // 1. Znane adresy.
  if (input.knownUrls.length > 0 && (await attempt('known', 0, async () => [...input.knownUrls]))) return result();

  // 2. OSM.
  if (deps.osm) {
    const osm = deps.osm;
    if (await attempt('osm', 0, () => osm(input.company))) return result();
  } else skipped.push('osm:disabled');

  // 3. Warianty domen z nazwy, tylko z rekordem DNS.
  if (deps.hasDns) {
    const hasDns = deps.hasDns;
    const collect = async () => {
      const guesses: string[] = [];
      for (const host of domainCandidates(input.company.name)) {
        if (guesses.length >= (input.maxGuesses ?? 6)) break;
        if (seen.has(host)) continue;
        try {
          if (await hasDns(host)) guesses.push(host);
        } catch {
          // Brak odpowiedzi DNS = brak domeny.
        }
      }
      return guesses;
    };
    if (await attempt('domain_guess', 0, collect)) return result();
  } else skipped.push('domain_guess:no_dns');

  // 4. Brave – ostatnie źródło płatne; nie gdy jest już PROBABLE (wystarczy przegląd człowieka).
  const bestSoFar = best as ResolvedFinding | null;
  if (!input.allowPaidSearch) skipped.push('brave:prefilter');
  else if (!deps.search) skipped.push('brave:disabled');
  else if (bestSoFar && bestSoFar.evidence.category === 'PROBABLE') skipped.push('brave:probable_found');
  else {
    const search = deps.search;
    paidSearches += 1;
    if (await attempt('brave', 1, () => search(buildPaidQuery(input.company), { subjectId: input.subjectId, kind: 'site_search' }))) return result();
  }

  // 5. Meta (oficjalne Graph API) – adres strony WWW z profilu firmy; adapter domyślnie wyłączony (brak wywołań).
  if (deps.meta) {
    const meta = deps.meta;
    await attempt('future_meta', 0, () => meta(input.company));
  } else skipped.push('future_meta:disabled');

  return result();
}