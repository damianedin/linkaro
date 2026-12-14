import { normalizeName, normalizePostcode } from '../normalize.js';

/**
 * Bezpłatne źródło adresów WWW firm: OpenStreetMap (Nominatim). Bez klucza API, zgodnie z zasadami użycia
 * (maks. 1 żądanie na sekundę, identyfikowalny klient). Wynik to tylko KANDYDAT adresu: stronę i tak musi
 * potwierdzić zwykła weryfikacja treści (numer rejestrowy obok nazwy lub nazwa z kodem pocztowym).
 */

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const USER_AGENT = 'LINKARO-MVP/1.0 (business website contact check)';
const MIN_INTERVAL_MS = 1_100;
const RESULT_LIMIT = 5;
const LEGAL_FORM_TAIL = /(\s+(ltd|limited|llp|plc|cic))+\.?\s*$/i;

export interface OsmCompany {
  name: string;
  city: string | null;
  postcode: string | null;
}

export interface OsmLookup {
  websitesFor(company: OsmCompany): Promise<string[]>;
}

interface NominatimResult {
  name?: string;
  namedetails?: { name?: string };
  address?: Record<string, string | undefined>;
  extratags?: Record<string, string | undefined>;
}

/** Nazwa bez formy prawnej i znaków: do porównań z nazwą w OSM. */
function comparableName(name: string): string {
  return normalizeName(name.replace(LEGAL_FORM_TAIL, ''));
}

/** Nazwa w OSM pasuje wyłącznie przy zgodności całej nazwy (bez form prawnych); brak częściowych dopasowań. */
function nameMatches(companyName: string, candidate: string | undefined): boolean {
  if (!candidate) return false;
  const wanted = comparableName(companyName);
  return wanted.length >= 3 && wanted === comparableName(candidate);
}

/** Miejscowość lub kod pocztowy z adresu OSM musi zgadzać się z danymi firmy (bez tego nazwa jest za ogólna). */
function locationMatches(company: OsmCompany, result: NominatimResult): boolean {
  const wantedOutward = normalizePostcode(company.postcode ?? undefined).outward;
  const address = result.address ?? {};
  const resultOutward = normalizePostcode(address.postcode).outward;
  if (wantedOutward && resultOutward) return wantedOutward === resultOutward;
  if (!company.city) return false;
  const wantedCity = normalizeName(company.city);
  const cities = [address.city, address.town, address.village, address.suburb, address.county].map((value) =>
    normalizeName(value ?? ''),
  );
  return cities.some((city) => city.length > 0 && city === wantedCity);
}

/** Adres WWW z tagów OSM (kilka popularnych kluczy); zwraca tylko poprawne adresy http(s). */
function websiteOf(result: NominatimResult): string | null {
  const raw = result.extratags?.website ?? result.extratags?.['contact:website'] ?? result.extratags?.url;
  if (!raw) return null;
  try {
    const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export class OpenStreetMapLookup implements OsmLookup {
  private queue: Promise<unknown> = Promise.resolve();
  private lastCallAt = 0;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async websitesFor(company: OsmCompany): Promise<string[]> {
    const query = [company.name.replace(LEGAL_FORM_TAIL, ''), company.city ?? company.postcode ?? ''].join(' ').trim();
    if (query.length === 0) return [];
    let results: NominatimResult[];
    try {
      results = await this.request(query);
    } catch {
      // Błąd źródła OSM nie przerywa wzbogacania: kandydaci z domen nadal są sprawdzane.
      return [];
    }
    const urls = results
      .filter((result) => nameMatches(company.name, result.name ?? result.namedetails?.name))
      .filter((result) => locationMatches(company, result))
      .map(websiteOf)
      .filter((url): url is string => url !== null);
    return [...new Set(urls)];
  }

  /** Żądania są ustawiane w kolejce, aby zachować limit 1 żądanie na sekundę także przy równoległych wywołaniach. */
  private request(query: string): Promise<NominatimResult[]> {
    const run = this.queue.then(async () => {
      const wait = this.lastCallAt + MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      this.lastCallAt = Date.now();
      const url = new URL(NOMINATIM_URL);
      url.search = new URLSearchParams({
        format: 'jsonv2',
        addressdetails: '1',
        extratags: '1',
        namedetails: '1',
        countrycodes: 'gb',
        limit: String(RESULT_LIMIT),
        q: query,
      }).toString();
      const response = await this.fetchImpl(url, {
        headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Nominatim HTTP ${response.status}`);
      const body: unknown = await response.json();
      return Array.isArray(body) ? (body as NominatimResult[]) : [];
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}
