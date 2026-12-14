import type { ScoringCompany } from './evidence-scorer.js';
import { nameVariants } from './name-variants.js';
import { hostOf } from './site-resolver.js';

/**
 * Growth v2 / P5: adapter Facebook Business Discovery – WYŁĄCZNIE oficjalne Meta Graph API (Pages API).
 *
 * Stan: przygotowany kod, BEZ wywołań. Adapter działa tylko, gdy jednocześnie:
 *   - META_DISCOVERY_ENABLED=true (konfiguracja; domyślnie false),
 *   - jest token aplikacji z uprawnieniem „Page Public Metadata Access” (wymaga App Review Meta),
 *   - przekazano fetchImpl (w API: globalny fetch).
 * TODO(owner): utworzenie aplikacji Meta, App Review dla Page Public Metadata Access, token w sekrecie
 *              (nigdy w kodzie ani w repozytorium), decyzja o włączeniu. Do tego czasu adapter zwraca 'disabled'.
 * Zakazane: scraping stron facebook.com, logowanie kontem prywatnym, wysyłanie wiadomości, publikowanie.
 */

export const META_GRAPH_VERSION = 'v21.0';
const GRAPH_BASE = 'https://graph.facebook.com';

export interface MetaPage {
  id: string;
  name: string;
  link: string | null;
  website: string | null;
  city: string | null;
  postcode: string | null;
}

export type MetaLookup =
  | { status: 'disabled'; reason: string }
  | { status: 'error'; reason: string }
  | { status: 'ok'; pages: MetaPage[]; matched: MetaPage | null };

export interface MetaAdapterOptions {
  enabled: boolean;
  accessToken?: string | null;
  fetchImpl?: typeof fetch;
  graphVersion?: string;
  timeoutMs?: number;
  /** Maksimum zapytań na przebieg (twardy limit, jak przy Brave). */
  maxRequests?: number;
}

interface GraphPage {
  id?: unknown;
  name?: unknown;
  link?: unknown;
  website?: unknown;
  location?: { city?: unknown; zip?: unknown };
}

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** Pole `website` na stronie Page bywa listą oddzieloną spacjami / przecinkami; bierzemy pierwszy poprawny adres http(s). */
export function firstWebsite(raw: string | null): string | null {
  if (!raw) return null;
  for (const part of raw.split(/[\s,;]+/)) {
    const candidate = part.includes('://') ? part : `https://${part}`;
    const host = hostOf(candidate);
    if (host && !/(^|\.)(facebook|fb|instagram)\.com$/.test(host)) return candidate;
  }
  return null;
}

/** Dopasowanie Page do firmy: pełna nazwa lub wariant ORAZ zgodny kod pocztowy albo miasto. Sama nazwa nie wystarcza. */
export function matchPage(company: ScoringCompany, pages: readonly MetaPage[]): MetaPage | null {
  const variants = nameVariants(company.name);
  const names = new Set([variants.full, ...variants.variants].filter((name) => name.length >= 3));
  const norm = (value: string | null | undefined) => (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const postcode = norm(company.postcode).replace(/ /g, '');
  const city = norm(company.city?.split(',')[0] ?? null);
  const hits = pages.filter((page) => {
    const nameOk = names.has(norm(page.name)) || [...names].some((name) => norm(page.name).startsWith(`${name} `));
    const placeOk = (postcode.length >= 5 && norm(page.postcode).replace(/ /g, '') === postcode) || (city.length >= 3 && norm(page.city) === city);
    return nameOk && placeOk;
  });
  // Dwie pasujące strony = niejednoznaczność → brak dopasowania (decyzja człowieka).
  return hits.length === 1 ? hits[0]! : null;
}

export class MetaPagesAdapter {
  private requests = 0;
  constructor(private readonly options: MetaAdapterOptions) {}

  get available(): boolean {
    return this.options.enabled && Boolean(this.options.accessToken) && Boolean(this.options.fetchImpl);
  }

  async lookup(company: ScoringCompany): Promise<MetaLookup> {
    if (!this.options.enabled) return { status: 'disabled', reason: 'META_DISCOVERY_ENABLED=false' };
    if (!this.options.accessToken) return { status: 'disabled', reason: 'brak tokenu (App Review Meta – TODO właściciela)' };
    if (!this.options.fetchImpl) return { status: 'disabled', reason: 'brak klienta HTTP' };
    if (this.requests >= (this.options.maxRequests ?? 100)) return { status: 'disabled', reason: 'limit zapytań przebiegu' };
    this.requests += 1;

    const url = new URL(`${GRAPH_BASE}/${this.options.graphVersion ?? META_GRAPH_VERSION}/pages/search`);
    url.search = new URLSearchParams({ q: company.name.replace(/\b(limited|ltd)\b\.?/gi, '').trim(), fields: 'id,name,link,website,location' }).toString();
    let response: Response;
    try {
      response = await this.options.fetchImpl!(url, {
        headers: { authorization: `Bearer ${this.options.accessToken}`, accept: 'application/json' },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
    } catch (error) {
      return { status: 'error', reason: error instanceof Error ? error.message : 'network' };
    }
    if (!response.ok) return { status: 'error', reason: `HTTP ${response.status}` };
    const body = (await response.json()) as { data?: GraphPage[] };
    const pages: MetaPage[] = (body.data ?? []).flatMap((page) => {
      const id = str(page.id);
      const name = str(page.name);
      return id && name ? [{ id, name, link: str(page.link), website: firstWebsite(str(page.website)), city: str(page.location?.city), postcode: str(page.location?.zip) }] : [];
    });
    return { status: 'ok', pages, matched: matchPage(company, pages) };
  }

  /** Źródło dla resolvera stron: adres WWW z dopasowanej Page (lub brak). */
  websiteSource(): (company: ScoringCompany) => Promise<string[]> {
    return async (company) => {
      const result = await this.lookup(company);
      return result.status === 'ok' && result.matched?.website ? [result.matched.website] : [];
    };
  }
}

/**
 * Konfiguracja z env: META_DISCOVERY_ENABLED=true, token z pliku META_ACCESS_TOKEN_FILE (sekret Dockera; nigdy z env jawnie),
 * limit META_MAX_REQUESTS (domyślnie 50, maks. 500). Brak flagi lub pliku → adapter 'disabled' bez żadnych żądań.
 */
export function metaOptionsFromEnv(env: NodeJS.ProcessEnv, readFile: (path: string) => string | null): MetaAdapterOptions {
  const enabled = env.META_DISCOVERY_ENABLED === 'true';
  const tokenFile = env.META_ACCESS_TOKEN_FILE?.trim();
  const token = enabled && tokenFile ? readFile(tokenFile)?.trim() || null : null;
  const max = Number.parseInt(env.META_MAX_REQUESTS ?? '', 10);
  return {
    enabled,
    accessToken: token,
    fetchImpl: enabled && token ? fetch : undefined,
    maxRequests: Number.isFinite(max) && max > 0 ? Math.min(max, 500) : 50,
  };
}
