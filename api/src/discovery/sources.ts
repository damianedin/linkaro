import { z } from 'zod';
import type { RequestLimiter } from './rate-limiter.js';

/** Jeden wynik wyszukiwania. Pola są surowe z źródła; normalizacja odbywa się w insertCompany. */
export interface SearchHit {
  companyNumber: string;
  companyName: string;
  postcode: string | null;
  locality: string | null;
  region: string | null;
  country: string | null;
  sicCodes: string[];
  sourceUrl: string;
}

export interface SearchQuery {
  sicCode: string;
  location: string | null;
  startIndex: number;
  size: number;
}

export interface SearchPage {
  hits: SearchHit[];
  totalResults: number;
}

/** Źródło wyszukiwania firm. Implementacje: Companies House (na żywo) oraz fixture (dane syntetyczne, do testów). */
export interface CompanySearchSource {
  readonly sourceCode: 'companies_house' | 'fixture';
  search(query: SearchQuery): Promise<SearchPage>;
}

/** Źródło przekroczyło limit zapytań; zadanie zostaje w kolejce i wznowi się od zapisanego kursora. */
export class RateLimitedError extends Error {
  constructor(readonly retryAfterMs: number) {
    super('Przekroczono limit zapytań źródła');
    this.name = 'RateLimitedError';
  }
}

/** Brak klucza API dla źródła wymagającego klucza. */
export class SourceNotConfiguredError extends Error {
  constructor(sourceCode: string) {
    super(`Źródło ${sourceCode} nie jest skonfigurowane (brak sekretu)`);
    this.name = 'SourceNotConfiguredError';
  }
}

const CH_BASE_URL = 'https://api.company-information.service.gov.uk';
const CH_TIMEOUT_MS = 15_000;
const DEFAULT_RETRY_AFTER_MS = 300_000;

const chAddress = z
  .object({
    postal_code: z.string().optional(),
    locality: z.string().optional(),
    region: z.string().optional(),
    country: z.string().optional(),
  })
  .partial();

const chItem = z.object({
  company_number: z.string().min(1),
  company_name: z.string().min(1),
  company_status: z.string().optional(),
  registered_office_address: chAddress.optional(),
  sic_codes: z.array(z.string()).optional(),
});

/**
 * Kształt odpowiedzi Advanced Search (GET /advanced-search/companies): liczba trafień w polu `hits`, wyniki w `items`.
 * Pola `total_results` / `items_per_page` należą do innych endpointów wyszukiwania i tu nie występują.
 */
const chPage = z.object({
  hits: z.number().int().nonnegative(),
  items: z.array(chItem).default([]),
});

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

export function toSearchHit(item: z.infer<typeof chItem>): SearchHit {
  const address = item.registered_office_address ?? {};
  return {
    companyNumber: item.company_number,
    companyName: item.company_name,
    postcode: nonEmpty(address.postal_code),
    locality: nonEmpty(address.locality),
    region: nonEmpty(address.region),
    country: nonEmpty(address.country),
    sicCodes: item.sic_codes ?? [],
    sourceUrl: `https://find-and-update.company-information.service.gov.uk/company/${item.company_number}`,
  };
}

/** Companies House Advanced Search (aktywne firmy wg kodu SIC i lokalizacji). Klucz API idzie jako Basic (klucz:pusty). */
export class CompaniesHouseSource implements CompanySearchSource {
  readonly sourceCode = 'companies_house' as const;

  constructor(
    private readonly apiKey: string,
    private readonly limiter: RequestLimiter,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async search(query: SearchQuery): Promise<SearchPage> {
    await this.limiter.acquire();
    const url = new URL('/advanced-search/companies', CH_BASE_URL);
    url.searchParams.set('sic_codes', query.sicCode);
    url.searchParams.set('company_status', 'active');
    url.searchParams.set('size', String(query.size));
    url.searchParams.set('start_index', String(query.startIndex));
    if (query.location) url.searchParams.set('location', query.location);

    const response = await this.fetchFn(url, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${this.apiKey}:`).toString('base64')}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(CH_TIMEOUT_MS),
    });

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      this.limiter.penalize(retryAfterMs);
      throw new RateLimitedError(retryAfterMs);
    }
    // Dokumentacja: 404 oznacza brak wyników, a nie awarię.
    if (response.status === 404) return { hits: [], totalResults: 0 };
    if (!response.ok) {
      throw new Error(`Companies House zwrócił HTTP ${response.status}`);
    }

    const body = chPage.parse(await response.json());
    return { hits: body.items.map(toSearchHit), totalResults: body.hits };
  }
}

function parseRetryAfter(header: string | null): number {
  if (!header) return DEFAULT_RETRY_AFTER_MS;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : DEFAULT_RETRY_AFTER_MS;
}

const FIXTURE_REGIONS = [
  { region: 'Scotland', country: 'Scotland', locality: 'Glasgow', postcode: 'G1 1AA' },
  { region: 'England', country: 'England', locality: 'Leeds', postcode: 'LS1 1AA' },
] as const;

/**
 * Dane syntetyczne o strukturze odpowiedzi Companies House. Numery firm mają prefiks FX (nie są prawdziwe).
 * Służy do testów i do demonstracji pipeline'u bez klucza API.
 */
export class FixtureCompanySource implements CompanySearchSource {
  readonly sourceCode = 'fixture' as const;

  constructor(private readonly totalPerSic = 150) {}

  async search(query: SearchQuery): Promise<SearchPage> {
    const end = Math.min(this.totalPerSic, query.startIndex + query.size);
    const hits: SearchHit[] = [];
    for (let index = query.startIndex; index < end; index += 1) {
      const place = FIXTURE_REGIONS[index % FIXTURE_REGIONS.length] ?? FIXTURE_REGIONS[0];
      const number = `FX${query.sicCode}${String(index + 1).padStart(4, '0')}`;
      hits.push({
        companyNumber: number,
        companyName: `Fixture Cleaning ${query.sicCode} ${index + 1} Ltd`,
        postcode: place.postcode,
        locality: place.locality,
        region: place.region,
        country: place.country,
        sicCodes: [query.sicCode],
        sourceUrl: `fixture://${number}`,
      });
    }
    return { hits, totalResults: this.totalPerSic };
  }
}
