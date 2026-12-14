import { normalizeChNumber } from '../company-number.js';
import { MetaPagesAdapter, firstWebsite } from '../meta-adapter.js';
import { isBlockedSiteHost } from '../../enrichment/website-match.js';
import { hostOf } from '../site-resolver.js';
import { sourceRecord, type AdapterStatus, type SourceAdapter, type SourceQuery, type SourceRecord } from './types.js';

/**
 * Adaptery źródeł Growth v2. Każdy ma czystą funkcję mapującą (testowaną na fixtures) i cienką warstwę HTTP
 * z wstrzykiwanym klientem – testy nie wykonują żadnych żądań sieciowych.
 */

export type FetchJson = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<unknown>;

const s = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const SOCIAL = /(^|\.)(facebook|fb|instagram)\.com$/;

/** Rozdziela adres na stronę WWW / Facebook / Instagram według hosta. */
export function splitWebPresence(urls: readonly (string | null | undefined)[]): { website: string | null; facebook: string | null; instagram: string | null } {
  const out = { website: null as string | null, facebook: null as string | null, instagram: null as string | null };
  for (const raw of urls) {
    const url = s(raw);
    if (!url) continue;
    const host = hostOf(url);
    if (!host) continue;
    const absolute = url.includes('://') ? url : `https://${url}`;
    if (/(^|\.)instagram\.com$/.test(host)) out.instagram ??= absolute;
    else if (SOCIAL.test(host)) out.facebook ??= absolute;
    else out.website ??= absolute;
  }
  return out;
}

// ---------------------------------------------------------------- Companies House (oficjalne API, darmowe)

interface ChItem {
  company_number?: unknown;
  title?: unknown;
  company_name?: unknown;
  company_status?: unknown;
  sic_codes?: unknown;
  date_of_creation?: unknown;
  address?: Record<string, unknown>;
  registered_office_address?: Record<string, unknown>;
}

export function mapCompaniesHouse(body: unknown, now: Date): SourceRecord[] {
  const items = ((body as { items?: ChItem[] })?.items ?? []) as ChItem[];
  return items.flatMap((item) => {
    const number = normalizeChNumber(s(item.company_number));
    const name = s(item.title) ?? s(item.company_name);
    if (!number || !name) return [];
    const address = item.registered_office_address ?? item.address ?? {};
    const status = s(item.company_status);
    const sic = Array.isArray(item.sic_codes) ? item.sic_codes.filter((code): code is string => typeof code === 'string') : [];
    return [sourceRecord({
      source: 'companies_house',
      external_id: number.canonical,
      legal_name: name,
      address: [s(address.address_line_1), s(address.address_line_2)].filter(Boolean).join(', '),
      postcode: s(address.postal_code),
      city: s(address.locality),
      source_url: `https://find-and-update.company-information.service.gov.uk/company/${number.canonical}`,
      evidence: [`CH: ${status ?? 'status nieznany'}`, ...(sic.length ? [`SIC ${sic.join(',')}`] : []), ...(s(item.date_of_creation) ? [`założona ${s(item.date_of_creation)}`] : [])],
      // Rejestr urzędowy: tożsamość pewna; aktywność obniża zaufanie, jeśli firma nie jest aktywna.
      confidence: status === 'active' ? 0.95 : 0.6,
    }, now)];
  });
}

export class CompaniesHouseSource implements SourceAdapter {
  readonly id = 'companies_house' as const;
  readonly kind = 'public_register' as const;
  readonly official = true;
  readonly costPerCall = 0;
  constructor(private readonly deps: { apiKey: string | null; fetchJson: FetchJson }) {}

  status(): AdapterStatus {
    return this.deps.apiKey ? { state: 'enabled' } : { state: 'disabled', reason: 'brak klucza Companies House' };
  }

  async search(query: SourceQuery, now: Date): Promise<SourceRecord[]> {
    const auth = { authorization: `Basic ${Buffer.from(`${this.deps.apiKey}:`).toString('base64')}` };
    const base = 'https://api.company-information.service.gov.uk';
    const number = normalizeChNumber(query.companyNumber);
    if (number) {
      const profile = await this.deps.fetchJson(`${base}/company/${number.canonical}`, { headers: auth });
      return mapCompaniesHouse({ items: [profile] }, now);
    }
    const size = String(Math.min(query.limit ?? 20, 100));
    let path: string;
    if (query.name) {
      path = `/search/companies?${new URLSearchParams({ q: query.name, items_per_page: size })}`;
    } else {
      // Wyszukiwanie zaawansowane (lokalizacja + SIC) – tylko na żądanie; codzienne CH pozostaje wyłączone w n8n.
      const params = new URLSearchParams({ size, company_status: 'active', start_index: String((query.page ?? 0) * Number(size)) });
      if (query.postcode || query.city) params.set('location', (query.postcode ?? query.city)!);
      if (query.categories?.length) params.set('sic_codes', query.categories.join(','));
      path = `/advanced-search/companies?${params}`;
    }
    return mapCompaniesHouse(await this.deps.fetchJson(`${base}${path}`, { headers: auth }), now);
  }
}

// ---------------------------------------------------------------- OpenStreetMap / Overpass (dane otwarte, darmowe)

interface OsmElement { type?: unknown; id?: unknown; tags?: Record<string, unknown> }

export function mapOverpass(body: unknown, now: Date): SourceRecord[] {
  const elements = ((body as { elements?: OsmElement[] })?.elements ?? []) as OsmElement[];
  return elements.flatMap((element) => {
    const tags = element.tags ?? {};
    const name = s(tags.name);
    const type = s(element.type);
    if (!name || !type || element.id === undefined) return [];
    const web = splitWebPresence([s(tags.website), s(tags['contact:website']), s(tags['contact:facebook']), s(tags.facebook), s(tags['contact:instagram'])]);
    const street = [s(tags['addr:housenumber']), s(tags['addr:street'])].filter(Boolean).join(' ');
    return [sourceRecord({
      source: 'osm',
      external_id: `${type}/${String(element.id)}`,
      legal_name: s(tags.official_name),
      trading_name: name,
      address: street || null,
      postcode: s(tags['addr:postcode']),
      city: s(tags['addr:city']),
      phone: s(tags.phone) ?? s(tags['contact:phone']),
      email: s(tags.email) ?? s(tags['contact:email']),
      ...web,
      source_url: `https://www.openstreetmap.org/${type}/${String(element.id)}`,
      evidence: [`OSM: ${['shop', 'amenity', 'craft', 'office'].map((key) => (s(tags[key]) ? `${key}=${s(tags[key])}` : '')).filter(Boolean).join(' ') || 'obiekt'}`],
      confidence: s(tags['addr:postcode']) ? 0.7 : 0.5,
    }, now)];
  });
}

/** Zapytanie Overpass: obiekty o nazwie (bez rozróżniania wielkości liter) w granicach UK lub miasta. */
export function overpassQuery(query: SourceQuery): string {
  // Najpierw escapowanie regex, potem literału QL (backslash i cudzysłów) – inaczej „\(” zostałby zjedzony przez parser QL.
  const regex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const literal = (value: string) => value.replace(/[\\"]/g, '\\$&');
  const area = query.city ? `area["name"="${literal(query.city)}"]["boundary"="administrative"]->.a;` : 'area["ISO3166-1"="GB"]->.a;';
  const filter = query.name ? `["name"~"^${literal(regex(query.name.trim()))}",i]` : '["name"]';
  return `[out:json][timeout:25];${area}nwr${filter}(area.a);out tags ${Math.min(query.limit ?? 20, 50)};`;
}

export class OverpassSource implements SourceAdapter {
  readonly id = 'osm' as const;
  readonly kind = 'open_data' as const;
  readonly official = true;
  readonly costPerCall = 0;
  constructor(private readonly deps: { fetchJson: FetchJson; endpoint?: string }) {}
  status(): AdapterStatus { return { state: 'enabled' }; }
  async search(query: SourceQuery, now: Date): Promise<SourceRecord[]> {
    if (!query.name && !query.city) return [];
    const body = await this.deps.fetchJson(this.deps.endpoint ?? 'https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data: overpassQuery(query) }).toString(),
    });
    return mapOverpass(body, now);
  }
}

// ---------------------------------------------------------------- Brave Search (płatne: 1 zapytanie = 1 cost unit)

const BOOKING_AND_LISTING_HOSTS = ['treatwell.co.uk', 'booksy.com', 'fresha.com', 'salonized.com', 'scoot.co.uk', 'hotfrog.co.uk', 'misterwhat.co.uk', 'tripadvisor.co.uk', 'tripadvisor.com', 'uk.linkedin.com', 'opentable.co.uk'];

export function isNotOwnWebsite(host: string): boolean {
  const lower = host.toLowerCase();
  return isBlockedSiteHost(lower) || BOOKING_AND_LISTING_HOSTS.some((suffix) => lower === suffix || lower.endsWith(`.${suffix}`));
}

export interface BraveHit { url: string; title?: string; description?: string }

export function mapBraveHits(hits: readonly BraveHit[], queryText: string, now: Date): SourceRecord[] {
  return hits.flatMap((hit, index) => {
    const host = hostOf(hit.url);
    if (!host) return [];
    const web = splitWebPresence([hit.url]);
    // Katalogi firm, rejestry i platformy rezerwacji to nie własna strona – nie mogą dać WEBSITE_FOUND.
    if (web.website && isNotOwnWebsite(host)) return [];
    return [sourceRecord({
      source: 'brave',
      external_id: hit.url,
      trading_name: s(hit.title),
      ...web,
      source_url: hit.url,
      evidence: [`Brave: „${queryText}” → ${host}`],
      // Wynik wyszukiwarki to tylko kandydat; potwierdza go dopiero evidence-scorer (strona, numer CH, kod pocztowy).
      confidence: 0.3,
      cost_units: index === 0 ? 1 : 0,
    }, now)];
  });
}

export class BraveSource implements SourceAdapter {
  readonly id = 'brave' as const;
  readonly kind = 'paid_search' as const;
  readonly official = true;
  readonly costPerCall = 1;
  /** `client` – istniejący klient Brave z limitem miesięcznym i licznikiem (search-usage-ledger przy fladze v2). */
  constructor(private readonly deps: { client: { search(query: string): Promise<BraveHit[]> } | null }) {}
  status(): AdapterStatus { return this.deps.client ? { state: 'enabled' } : { state: 'disabled', reason: 'brak klucza Brave albo trwałego licznika (GROWTH_V2_ENABLED)' }; }
  async search(query: SourceQuery, now: Date): Promise<SourceRecord[]> {
    const text = [query.name, query.postcode ?? query.city].filter(Boolean).join(' ');
    if (!text) return [];
    return mapBraveHits(await this.deps.client!.search(text), text, now);
  }
}

// ---------------------------------------------------------------- Meta Graph API (BLOCKED do App Review)

export class MetaSource implements SourceAdapter {
  readonly id = 'meta' as const;
  readonly kind = 'platform_api' as const;
  readonly official = true;
  readonly costPerCall = 0;
  constructor(private readonly adapter: MetaPagesAdapter) {}
  status(): AdapterStatus {
    return this.adapter.available ? { state: 'enabled' } : { state: 'blocked', reason: 'BLOCKED: wymaga App Review Meta i tokenu (Page Public Metadata Access)' };
  }
  async search(query: SourceQuery, now: Date): Promise<SourceRecord[]> {
    if (!query.name) return [];
    const result = await this.adapter.lookup({ name: query.name, companyNumber: query.companyNumber ?? null, postcode: query.postcode ?? null, city: query.city ?? null });
    if (result.status !== 'ok' || !result.matched) return [];
    const page = result.matched;
    return [sourceRecord({
      source: 'meta',
      external_id: page.id,
      trading_name: page.name,
      postcode: page.postcode,
      city: page.city,
      website: firstWebsite(page.website),
      facebook: page.link ?? `https://www.facebook.com/${page.id}`,
      source_url: page.link,
      evidence: ['Meta Pages API: jedno dopasowanie nazwa + miejsce'],
      confidence: 0.7,
    }, now)];
  }
}

// ---------------------------------------------------------------- Google Places API (opcjonalne, płatne – NEEDS DAMIAN)

interface Place {
  id?: unknown;
  displayName?: { text?: unknown };
  formattedAddress?: unknown;
  nationalPhoneNumber?: unknown;
  websiteUri?: unknown;
  googleMapsUri?: unknown;
  businessStatus?: unknown;
  addressComponents?: { longText?: unknown; types?: unknown }[];
}

export function mapGooglePlaces(body: unknown, now: Date): SourceRecord[] {
  const places = ((body as { places?: Place[] })?.places ?? []) as Place[];
  return places.flatMap((place, index) => {
    const id = s(place.id);
    const name = s(place.displayName?.text);
    if (!id || !name) return [];
    const component = (type: string) => s(place.addressComponents?.find((item) => Array.isArray(item.types) && item.types.includes(type))?.longText);
    const web = splitWebPresence([s(place.websiteUri)]);
    return [sourceRecord({
      source: 'google_places',
      external_id: id,
      trading_name: name,
      address: s(place.formattedAddress),
      postcode: component('postal_code'),
      city: component('postal_town') ?? component('locality'),
      phone: s(place.nationalPhoneNumber),
      ...web,
      source_url: s(place.googleMapsUri),
      evidence: [`Google Places: ${s(place.businessStatus) ?? 'status nieznany'}`],
      confidence: 0.75,
      cost_units: index === 0 ? 1 : 0,
    }, now)];
  });
}

export const GOOGLE_PLACES_FIELD_MASK = 'places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.googleMapsUri,places.businessStatus,places.addressComponents';

export class GooglePlacesSource implements SourceAdapter {
  readonly id = 'google_places' as const;
  readonly kind = 'paid_search' as const;
  readonly official = true;
  readonly costPerCall = 1;
  constructor(private readonly deps: { enabled: boolean; apiKey: string | null; fetchJson: FetchJson }) {}
  status(): AdapterStatus {
    if (!this.deps.enabled || !this.deps.apiKey) return { state: 'blocked', reason: 'NEEDS DAMIAN: decyzja o kosztach i klucz Google Places API' };
    return { state: 'enabled' };
  }
  async search(query: SourceQuery, now: Date): Promise<SourceRecord[]> {
    const text = [query.name, query.postcode ?? query.city].filter(Boolean).join(' ');
    if (!text) return [];
    const body = await this.deps.fetchJson('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.deps.apiKey!, 'x-goog-fieldmask': GOOGLE_PLACES_FIELD_MASK },
      body: JSON.stringify({ textQuery: text, regionCode: 'GB', pageSize: Math.min(query.limit ?? 5, 20) }),
    });
    return mapGooglePlaces(body, now);
  }
}

// ---------------------------------------------------------------- Dane LINKARO (wewnętrzne)

export interface LinkaroCompanyRow {
  id: string;
  name: string;
  company_number: string | null;
  website: string | null;
  email: string | null;
  phone: string | null;
  /** Tabela companies nie ma kolumny adresu – pole opcjonalne dla innych źródeł wierszy. */
  address_line?: string | null;
  postcode: string | null;
  city: string | null;
  website_status?: string | null;
  facebook_url?: string | null;
}

export function mapLinkaroCompany(row: LinkaroCompanyRow, now: Date): SourceRecord {
  const web = splitWebPresence([row.website, row.facebook_url ?? null]);
  return sourceRecord({
    source: 'linkaro',
    external_id: row.id,
    legal_name: row.name,
    address: row.address_line ?? null,
    postcode: row.postcode,
    city: row.city,
    phone: row.phone,
    email: row.email,
    ...web,
    evidence: [
      ...(row.company_number ? [`CH ${normalizeChNumber(row.company_number)?.canonical ?? row.company_number}`] : []),
      ...(row.website_status ? [`website_status=${row.website_status}`] : []),
    ],
    confidence: row.website_status === 'confirmed' ? 0.9 : 0.8,
  }, now);
}

export class LinkaroSource implements SourceAdapter {
  readonly id = 'linkaro' as const;
  readonly kind = 'internal' as const;
  readonly official = true;
  readonly costPerCall = 0;
  constructor(private readonly deps: { load: (query: SourceQuery) => Promise<LinkaroCompanyRow[]> }) {}
  status(): AdapterStatus { return { state: 'enabled' }; }
  async search(query: SourceQuery, now: Date): Promise<SourceRecord[]> {
    return (await this.deps.load(query)).map((row) => mapLinkaroCompany(row, now));
  }
}

// ---------------------------------------------------------------- Samorejestracja i Claim (dane podane przez firmę)

export interface SelfRegistrationInput {
  id: string;
  businessName: string;
  companyNumber?: string | null;
  email: string;
  phone?: string | null;
  website?: string | null;
  facebook?: string | null;
  instagram?: string | null;
  postcode?: string | null;
  city?: string | null;
  /** Czy e-mail został potwierdzony kodem/linkiem. */
  emailVerified: boolean;
}

export function fromSelfRegistration(input: SelfRegistrationInput, now: Date): SourceRecord {
  const web = splitWebPresence([input.website, input.facebook, input.instagram]);
  const number = normalizeChNumber(input.companyNumber);
  return sourceRecord({
    source: 'self_registration',
    external_id: input.id,
    trading_name: input.businessName,
    postcode: input.postcode ?? null,
    city: input.city ?? null,
    phone: input.phone ?? null,
    email: input.email,
    ...web,
    evidence: [`samorejestracja${input.emailVerified ? ', e-mail potwierdzony' : ', e-mail niepotwierdzony'}`, ...(number ? [`deklarowany CH ${number.canonical}`] : [])],
    // Dane deklarowane: niepotwierdzone nie mogą nadpisać danych z rejestru.
    confidence: input.emailVerified ? 0.6 : 0.3,
  }, now);
}

export interface ClaimInput {
  claimId: string;
  companyId: string | null;
  companyName: string;
  status: string;
  /** Zastosowane (zatwierdzone przez człowieka) zmiany właściciela. */
  appliedUpdates: { field: string; value: string }[];
}

export function fromClaim(input: ClaimInput, now: Date): SourceRecord | null {
  if (input.status !== 'approved') return null; // tylko zgłoszenia zatwierdzone przez człowieka zasilają rejestr
  const value = (field: string) => input.appliedUpdates.filter((item) => item.field === field).at(-1)?.value ?? null;
  const web = splitWebPresence([value('website'), value('facebook_url')]);
  return sourceRecord({
    source: 'claim',
    external_id: input.claimId,
    legal_name: input.companyName,
    phone: value('phone'),
    email: value('email'),
    ...web,
    evidence: [`claim zatwierdzony${input.companyId ? ` dla firmy ${input.companyId}` : ''}`],
    confidence: 0.95,
  }, now);
}

/**
 * Konfiguracja Google Places z env (domyślnie zablokowane – NEEDS DAMIAN: koszty i klucz):
 * GOOGLE_PLACES_ENABLED=true, klucz wyłącznie z pliku GOOGLE_PLACES_API_KEY_FILE, budżet GOOGLE_PLACES_MAX_REQUESTS
 * (domyślnie 0 = brak płatnych zapytań; maks. 200 na przebieg). Budżet trafia do RunPolicy.maxCostUnits.
 */
export function googlePlacesConfigFromEnv(env: NodeJS.ProcessEnv, readFile: (path: string) => string | null): { enabled: boolean; apiKey: string | null; maxRequests: number } {
  const enabled = env.GOOGLE_PLACES_ENABLED === 'true';
  const keyFile = env.GOOGLE_PLACES_API_KEY_FILE?.trim();
  const apiKey = enabled && keyFile ? readFile(keyFile)?.trim() || null : null;
  const max = Number.parseInt(env.GOOGLE_PLACES_MAX_REQUESTS ?? '', 10);
  return { enabled, apiKey, maxRequests: Number.isFinite(max) && max > 0 ? Math.min(max, 200) : 0 };
}