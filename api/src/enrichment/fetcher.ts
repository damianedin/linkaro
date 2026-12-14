import { RequestLimiter } from '../discovery/rate-limiter.js';
import { isPathAllowed } from './robots.js';
import { assertPlausiblePublicUrl, assertResolvesToPublic, UnsafeUrlError } from './url-guard.js';

/** Identyfikator klienta bez danych operatora (zgodnie z zasadą: nie ujawniamy e-maila ani nazwy użytkownika). */
export const USER_AGENT = 'LINKARO-MVP/1.0 (business website contact check; respects robots.txt)';

const MAX_REDIRECTS = 3;
const HTML_TYPES = ['text/html', 'application/xhtml+xml'];

/** Zwalnia połączenie, gdy treść odpowiedzi nie jest potrzebna (przekierowanie, błąd, zły typ). */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Połączenie mogło być już zamknięte — nic do zrobienia.
  }
}

export type FetchFailure = 'unsafe' | 'robots' | 'status' | 'type' | 'size' | 'timeout' | 'network';

/** Przyczyna błędu; kod HTTP tylko tam, gdzie fetcher go zna (odpowiedź robots.txt lub strony). */
export interface FetchFailureInfo {
  reason: FetchFailure;
  httpStatus?: number;
}

export type FetchResult = { ok: true; url: URL; html: string } | ({ ok: false } & FetchFailureInfo);

/** Dołącza kod HTTP tylko wtedy, gdy jest znany (bez klucza `httpStatus: undefined`). */
const withStatus = (httpStatus: number | undefined): { httpStatus?: number } => (httpStatus === undefined ? {} : { httpStatus });

export interface PageFetcher {
  fetchHtml(url: URL): Promise<FetchResult>;
}

export interface PoliteFetcherOptions {
  timeoutMs?: number;
  maxBytes?: number;
  minIntervalMs?: number;
  fetchImpl?: typeof fetch;
  resolve?: (hostname: string) => Promise<void>;
}

/**
 * Pobieranie stron HTML z zabezpieczeniami: sprawdzenie robots.txt, ograniczenie tempa per host,
 * limit czasu i rozmiaru, ręczna obsługa przekierowań z ponowną walidacją każdego hopa.
 */
/** Stan robots.txt dla originu: treść (null = brak ograniczeń) i kod HTTP, gdy to on zadecydował o zakazie. */
interface RobotsState {
  text: string | null;
  status?: number;
}

export class PoliteFetcher implements PageFetcher {
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly resolve: (hostname: string) => Promise<void>;
  private readonly limiters = new Map<string, RequestLimiter>();
  private readonly robotsCache = new Map<string, Promise<RobotsState>>();

  constructor(options: PoliteFetcherOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxBytes = options.maxBytes ?? 1_500_000;
    this.minIntervalMs = options.minIntervalMs ?? 2_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.resolve = options.resolve ?? ((hostname) => assertResolvesToPublic(hostname));
  }

  async fetchHtml(url: URL): Promise<FetchResult> {
    let current = url;
    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        assertPlausiblePublicUrl(current);
        await this.resolve(current.hostname);

        const robots = await this.robotsFor(current);
        if (!isPathAllowed(robots.text, `${current.pathname}${current.search}`)) return { ok: false, reason: 'robots', ...withStatus(robots.status) };

        const response = await this.request(current);
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          await discardBody(response);
          if (!location) return { ok: false, reason: 'status', ...withStatus(response.status) };
          current = new URL(location, current);
          continue;
        }
        if (response.status !== 200) {
          await discardBody(response);
          return { ok: false, reason: 'status', ...withStatus(response.status) };
        }

        const type = (response.headers.get('content-type') ?? '').toLowerCase();
        if (!HTML_TYPES.some((t) => type.includes(t))) {
          await discardBody(response);
          return { ok: false, reason: 'type' };
        }
        const body = await this.readLimited(response);
        if (body === null) return { ok: false, reason: 'size' };
        return { ok: true, url: current, html: body };
      }
      return { ok: false, reason: 'status' };
    } catch (error) {
      if (error instanceof UnsafeUrlError) return { ok: false, reason: 'unsafe' };
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        return { ok: false, reason: 'timeout' };
      }
      return { ok: false, reason: 'network' };
    }
  }

  private limiterFor(host: string): RequestLimiter {
    let limiter = this.limiters.get(host);
    if (!limiter) {
      limiter = new RequestLimiter(this.minIntervalMs);
      this.limiters.set(host, limiter);
    }
    return limiter;
  }

  private async request(url: URL): Promise<Response> {
    await this.limiterFor(url.hostname).acquire();
    return this.fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  /**
   * robots.txt dla originu (cache na czas życia obiektu, czyli jednego przebiegu).
   * RFC 9309: 4xx = brak reguł (można pobierać stronę); 5xx, błąd sieci i timeout = zakaz (fail-safe).
   */
  private robotsFor(url: URL): Promise<RobotsState> {
    const origin = url.origin;
    let cached = this.robotsCache.get(origin);
    if (!cached) {
      cached = this.loadRobots(origin);
      this.robotsCache.set(origin, cached);
    }
    return cached;
  }

  private async loadRobots(origin: string): Promise<RobotsState> {
    const disallowAll = 'User-agent: *\nDisallow: /';
    try {
      let target = new URL('/robots.txt', origin);
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        assertPlausiblePublicUrl(target);
        await this.resolve(target.hostname);
        const response = await this.request(target);
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) return { text: disallowAll, status: response.status };
          target = new URL(location, target);
          continue;
        }
        if (response.status >= 400 && response.status < 500) {
          await discardBody(response);
          return { text: null, status: response.status };
        }
        if (response.status !== 200) return { text: disallowAll, status: response.status };
        return { text: (await this.readLimited(response)) ?? disallowAll };
      }
      return { text: disallowAll };
    } catch {
      return { text: disallowAll };
    }
  }

  /** Czyta treść do limitu bajtów; null przy przekroczeniu. */
  private async readLimited(response: Response): Promise<string | null> {
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > this.maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
  }
}
