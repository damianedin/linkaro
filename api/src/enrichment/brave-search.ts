import { SearchHaltedError, type SearchOptions, type WebSearchProvider } from './search.js';
import type { SearchOutcome, SearchUsageLedger } from '../growth/search-usage-ledger.js';

/**
 * Brave Search API (endpoint Web Search). Plan jest płatny z miesięcznym kredytem bezpłatnym ($5 ≈ 1000 zapytań).
 * Zabezpieczenia, aby nigdy nie wygenerować opłaty:
 *  - licznik miesięczny w pamięci procesu z twardym limitem (domyślnie 900 zapytań); po restarcie API licznik
 *    zaczyna od zera, więc przed produkcją licznik trzeba utrwalić w bazie (patrz raport wdrożeniowy);
 *  - HTTP 402 (CREDIT_EXHAUSTED / USAGE_LIMIT_EXCEEDED) i 429 (RATE_LIMITED / QUOTA_LIMITED) zatrzymują adapter
 *    na stałe; nie ma ponawiania. Konfiguracja limitu wydatków w panelu Brave musi wynosić 0 USD ponad kredyt;
 *  - klucz tylko z sekretu poza projektem (nigdy w kodzie); brak klucza = brak instancji i brak wywołań.
 * Wyniki są tylko kandydatami adresów; potwierdza je treść strony (jak w Tavily).
 */

export const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
/** Domyślny twardy limit miesięczny (zapas poniżej ~1000 zapytań z kredytu $5). */
export const BRAVE_DEFAULT_MONTHLY_LIMIT = 900;

export interface BraveSearchOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  monthlyLimit?: number;
  /** Zegar wstrzykiwany w testach (miesiąc licznika). */
  now?: () => Date;
  /**
   * Growth v2: trwały licznik w bazie (tabela search_usage). Gdy podany: limit liczony z bazy (przetrwa restart),
   * rezerwacja przed każdym żądaniem, a każdy błąd licznika zatrzymuje wyszukiwanie (fail closed).
   */
  ledger?: SearchUsageLedger;
}

interface BraveResponse {
  web?: { results?: Array<{ url?: unknown }> };
}

function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export class BraveSearchProvider implements WebSearchProvider {
  readonly code = 'brave' as const;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly monthlyLimit: number;
  private readonly now: () => Date;
  private stopped = false;
  private batchReady = false;
  private monthCounter = { month: '', used: 0 };
  private readonly ledger: SearchUsageLedger | null;

  constructor(options: BraveSearchOptions) {
    if (!options.apiKey) throw new Error('Brak klucza Brave Search');
    this.apiKey = options.apiKey;
    this.ledger = options.ledger ?? null;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.monthlyLimit = options.monthlyLimit ?? BRAVE_DEFAULT_MONTHLY_LIMIT;
    this.now = options.now ?? (() => new Date());
  }

  get halted(): boolean {
    return this.stopped;
  }

  /** Stan miesięczny: lokalny licznik nie pozwala przekroczyć limitu nawet przy restarcie w tym samym miesiącu. */
  async beginBatch(): Promise<void> {
    if (this.stopped) throw new SearchHaltedError('Wyszukiwanie Brave zatrzymane');
    const month = monthKey(this.now());
    if (this.monthCounter.month !== month) this.monthCounter = { month, used: 0 };
    if (this.ledger) {
      let persisted: number;
      try {
        persisted = await this.ledger.monthUsed('brave', month);
      } catch {
        this.stopped = true;
        throw new SearchHaltedError('Trwały licznik Brave niedostępny — wyszukiwanie zatrzymane');
      }
      this.monthCounter.used = Math.max(this.monthCounter.used, persisted);
    }
    if (this.monthCounter.used >= this.monthlyLimit) {
      throw new SearchHaltedError('Osiągnięto miesięczny limit zapytań Brave');
    }
    this.batchReady = true;
  }

  private async reserve(month: string, query: string, options: SearchOptions): Promise<string | null> {
    if (!this.ledger) return null;
    let reservation;
    try {
      reservation = await this.ledger.reserve('brave', month, this.monthlyLimit, query, options.usage ?? {});
    } catch {
      this.stopped = true;
      throw new SearchHaltedError('Trwały licznik Brave niedostępny — wyszukiwanie zatrzymane');
    }
    if (!reservation) {
      // Limit miesięczny albo wspólny dzienny (licznik w bazie). Bez zapamiętywania w procesie: kolejna partia sprawdzi licznik ponownie.
      this.batchReady = false;
      throw new SearchHaltedError('Osiągnięto limit zapytań Brave (miesięczny lub dzienny, licznik w bazie)');
    }
    this.monthCounter.used = Math.max(this.monthCounter.used, reservation.usedAfter);
    return reservation.id;
  }

  private async finish(id: string | null, outcome: SearchOutcome, status: number | null): Promise<void> {
    if (!this.ledger || id === null) return;
    // Wynik jest tylko opisem: rezerwacja już liczy się do limitu, więc błąd zapisu wyniku niczego nie odblokowuje.
    await this.ledger.finish(id, outcome, status).catch(() => undefined);
  }

  async search(query: string, limit: number, options: SearchOptions = {}): Promise<string[]> {
    if (!this.batchReady || this.stopped) throw new SearchHaltedError('Wyszukiwanie Brave niegotowe (brak beginBatch)');
    const month = monthKey(this.now());
    if (this.monthCounter.month !== month) this.monthCounter = { month, used: 0 };
    if (this.monthCounter.used >= this.monthlyLimit) {
      throw new SearchHaltedError('Osiągnięto miesięczny limit zapytań Brave');
    }

    const url = new URL(BRAVE_ENDPOINT);
    url.search = new URLSearchParams({ q: query, count: String(Math.min(Math.max(limit, 1), 20)), country: 'gb', safesearch: 'off' }).toString();
    // Licznik rośnie przed żądaniem: nawet nieudane wywołanie może zostać rozliczone przez dostawcę.
    const reservationId = await this.reserve(month, query, options);
    if (!this.ledger) this.monthCounter.used += 1;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: { accept: 'application/json', 'x-subscription-token': this.apiKey },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      await this.finish(reservationId, 'network_error', null);
      throw error;
    }
    if (response.status === 402 || response.status === 429) {
      this.stopped = true;
      await this.finish(reservationId, 'halted', response.status);
      throw new SearchHaltedError(`Brave HTTP ${response.status}: wyszukiwanie zatrzymane`);
    }
    if (!response.ok) {
      await this.finish(reservationId, 'http_error', response.status);
      throw new Error(`Brave HTTP ${response.status}`);
    }
    await this.finish(reservationId, 'ok', response.status);

    const body = (await response.json()) as BraveResponse;
    const excluded = new Set((options.excludeDomains ?? []).map((domain) => domain.toLowerCase()));
    const urls: string[] = [];
    for (const item of body.web?.results ?? []) {
      if (typeof item.url !== 'string') continue;
      try {
        const host = new URL(item.url).hostname.toLowerCase().replace(/^www\./, '');
        if (excluded.has(host) || [...excluded].some((domain) => host.endsWith(`.${domain}`))) continue;
        urls.push(item.url);
      } catch {
        // Niepoprawny adres z wyniku jest pomijany.
      }
    }
    return urls.slice(0, limit);
  }
}
