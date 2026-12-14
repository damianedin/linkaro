/**
 * Ogranicznik liczby zapytań: co najmniej `minIntervalMs` między kolejnymi żądaniami do źródła.
 * Companies House limituje klucz do 600 żądań / 5 min (ok. 2/s); domyślnie używamy bezpieczniejszego odstępu.
 * Zegar i uśpienie są wstrzykiwane, aby testy nie czekały w rzeczywistym czasie.
 */
export class RequestLimiter {
  private nextAllowedAt = 0;

  constructor(
    private readonly minIntervalMs: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async acquire(): Promise<void> {
    const start = Math.max(this.now(), this.nextAllowedAt);
    const wait = start - this.now();
    if (wait > 0) await this.sleep(wait);
    this.nextAllowedAt = start + this.minIntervalMs;
  }

  /** Wstrzymuje kolejne żądania po odpowiedzi 429 (Retry-After). */
  penalize(ms: number): void {
    this.nextAllowedAt = Math.max(this.nextAllowedAt, this.now() + ms);
  }
}
