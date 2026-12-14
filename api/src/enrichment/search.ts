/**
 * Opcjonalne źródło kandydackich adresów WWW (Tavily Search API, plan darmowy). Domyślnie wyłączone (brak klucza = brak wywołań).
 * Wyniki są tylko KANDYDATAMI: każdy musi przejść potwierdzenie na stronie (numer rejestrowy / nazwa + kod pocztowy).
 * Nie scrapujemy wyników wyszukiwarek HTML (naruszałoby ich warunki).
 *
 * Twarde zabezpieczenia darmowego limitu (żadnych płatnych zapytań):
 *  - tylko search_depth 'basic' (1 kredyt); bez Extract/Crawl/Research (strony pobiera nasz fetcher);
 *  - `beginBatch()` odczytuje /usage DOKŁADNIE RAZ przed partią (nie przy każdej firmie). Plan musi mieć limit ≤ FREE_PLAN_CREDIT_LIMIT;
 *    dostępny budżet = limit − zużycie − rezerwa, a także lokalny licznik miesięczny;
 *  - błąd odczytu /usage, HTTP 429 lub brak limitu → stan `halted`: adapter NIE wysyła żadnego kolejnego żądania (bez ponawiania);
 *  - brak `beginBatch()` przed `search()` → wyszukiwanie zablokowane (fail closed).
 */
export interface SearchOptions {
  /** Domeny wykluczone po stronie wyszukiwarki (katalogi, rejestry, portale). Nie zużywa dodatkowych kredytów. */
  excludeDomains?: readonly string[];
  /** Growth v2: kontekst zapisu w trwałym liczniku (kandydat, rodzaj zapytania). Bez wpływu na żądanie. */
  usage?: { subjectId?: string | null; kind?: 'site_search' | 'email_fallback' | 'other' };
}

export interface WebSearchProvider {
  readonly code: 'tavily' | 'brave';
  /** Stan zatrzymania: po HTTP 429 lub błędzie limitu nie wykonuje się żadne żądanie. */
  readonly halted: boolean;
  /** Jednorazowe sprawdzenie limitu przed partią. Rzuca SearchHaltedError, gdy wyszukiwanie ma być wyłączone. */
  beginBatch(): Promise<void>;
  search(query: string, limit: number, options?: SearchOptions): Promise<string[]>;
}

/** Limit kredytów planu darmowego (Researcher) w Tavily. Wyższy limit oznacza płatny plan — wyszukiwanie zablokowane. */
export const FREE_PLAN_CREDIT_LIMIT = 1000;
/** Rezerwa poniżej limitu, aby nigdy nie dobić do zera w trakcie partii. */
export const CREDIT_RESERVE = 50;

/** Wyszukiwanie zatrzymane (limit, błąd odczytu limitu, HTTP 429). Nie jest ponawiane automatycznie. */
export class SearchHaltedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SearchHaltedError';
  }
}

export interface TavilySearchOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Zegar wstrzykiwany w testach (miesiąc licznika). */
  now?: () => Date;
}

interface TavilyUsageResponse {
  key?: { usage?: unknown; limit?: unknown };
}

interface TavilySearchResponse {
  results?: Array<{ url?: unknown }>;
}

/** Miesiąc rozliczeniowy w UTC, np. "2026-12". */
function monthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Tavily Search (plan darmowy). Jedno wyszukiwanie = 1 kredyt (search_depth 'basic').
 * Użycie: `await beginBatch()` raz, potem wiele `search()`. Po 429 instancja pozostaje zatrzymana.
 */
export class TavilySearchProvider implements WebSearchProvider {
  readonly code = 'tavily' as const;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private stopped = false;
  private batchReady = false;
  /** Kredyty, które wolno jeszcze zużyć w bieżącej partii (z /usage minus rezerwa, także względem lokalnego licznika). */
  private batchRemaining = 0;
  private localMonth = '';
  private localCredits = 0;

  constructor(private readonly options: TavilySearchOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.now = options.now ?? (() => new Date());
  }

  get halted(): boolean {
    return this.stopped;
  }

  /** Kredyty zużyte w bieżącym miesiącu przez tę instancję (bariera lokalna). */
  get localCreditsThisMonth(): number {
    return this.localMonth === monthKey(this.now()) ? this.localCredits : 0;
  }

  /** Jedyne wywołanie /usage na partię. */
  async beginBatch(): Promise<void> {
    this.assertNotStopped();
    let response: Response;
    try {
      response = await this.fetchImpl('https://api.tavily.com/usage', {
        headers: { Authorization: `Bearer ${this.options.apiKey}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      this.stopped = true;
      throw new SearchHaltedError('Nie udało się odczytać limitu Tavily — wyszukiwanie zatrzymane');
    }
    if (response.status === 429) {
      this.stopped = true;
      throw new SearchHaltedError('Tavily zwróciło HTTP 429 przy odczycie limitu — wyszukiwanie zatrzymane, bez ponawiania');
    }
    if (!response.ok) {
      this.stopped = true;
      throw new SearchHaltedError(`Odczyt limitu Tavily zwrócił status ${response.status} — wyszukiwanie zatrzymane`);
    }

    const body = (await response.json()) as TavilyUsageResponse;
    const limit = body.key?.limit;
    const usage = body.key?.usage;
    if (typeof limit !== 'number' || limit > FREE_PLAN_CREDIT_LIMIT) {
      this.stopped = true;
      throw new SearchHaltedError('Konto Tavily nie jest w planie darmowym (brak limitu lub limit wyższy niż darmowy) — wyszukiwanie zatrzymane');
    }
    if (typeof usage !== 'number') {
      this.stopped = true;
      throw new SearchHaltedError('Brak danych o zużyciu Tavily — wyszukiwanie zatrzymane');
    }

    const fromAccount = limit - usage - CREDIT_RESERVE;
    const fromLocalMonth = FREE_PLAN_CREDIT_LIMIT - CREDIT_RESERVE - this.localCreditsThisMonth;
    this.batchRemaining = Math.min(fromAccount, fromLocalMonth);
    this.batchReady = true;
    if (this.batchRemaining <= 0) {
      this.stopped = true;
      throw new SearchHaltedError(`Zużycie Tavily (${usage} z ${limit}) wyczerpuje darmowy limit — wyszukiwanie zatrzymane`);
    }
  }

  async search(query: string, limit: number, options: SearchOptions = {}): Promise<string[]> {
    this.assertNotStopped();
    if (!this.batchReady) throw new SearchHaltedError('Brak beginBatch() przed wyszukiwaniem — zablokowane');
    if (this.batchRemaining <= 0) throw new SearchHaltedError('Budżet kredytów partii wyczerpany — wyszukiwanie zatrzymane');

    this.batchRemaining -= 1;
    this.recordCredit();
    const response = await this.fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.options.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        search_depth: 'basic',
        max_results: Math.min(Math.max(limit, 1), 10),
        include_answer: false,
        include_raw_content: false,
        include_images: false,
        country: 'united kingdom',
        ...(options.excludeDomains?.length ? { exclude_domains: [...options.excludeDomains] } : {}),
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status === 429) {
      this.stopped = true;
      throw new SearchHaltedError('Tavily zwróciło HTTP 429 — wyszukiwanie zatrzymane, bez ponawiania');
    }
    if (!response.ok) throw new Error(`Wyszukiwarka zwróciła status ${response.status}`);

    const data = (await response.json()) as TavilySearchResponse;
    return (data.results ?? [])
      .map((item) => (typeof item.url === 'string' ? item.url : null))
      .filter((url): url is string => url !== null);
  }

  private assertNotStopped(): void {
    if (this.stopped) throw new SearchHaltedError('Wyszukiwanie zatrzymane — brak kolejnych żądań do Tavily');
  }

  private recordCredit(): void {
    const month = monthKey(this.now());
    if (this.localMonth !== month) {
      this.localMonth = month;
      this.localCredits = 0;
    }
    this.localCredits += 1;
  }
}
