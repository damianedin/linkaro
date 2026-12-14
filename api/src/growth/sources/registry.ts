import { SourcePolicyError, type SourceAdapter, type SourceId, type SourceQuery, type SourceRecord } from './types.js';

export interface RunPolicy {
  /** Zgoda na źródła płatne (Brave, Google Places). Domyślnie false. */
  allowPaid?: boolean;
  /** Twardy budżet cost_units na przebieg (domyślnie 0 → tylko darmowe). */
  maxCostUnits?: number;
  /** Ograniczenie do wybranych źródeł (kolejność = kolejność wywołań). */
  only?: readonly SourceId[];
}

export interface RunAttempt {
  source: SourceId;
  outcome: 'ok' | 'skipped' | 'error';
  reason?: string;
  records: number;
  costUnits: number;
  durationMs: number;
}

export interface RunResult {
  records: SourceRecord[];
  attempts: RunAttempt[];
  costUnits: number;
}

/**
 * Rejestr źródeł: jedno miejsce egzekwowania zasad (oficjalność, płatność, budżet, BLOCKED).
 * Adaptery są wywoływane sekwencyjnie; błąd jednego źródła nie przerywa pozostałych.
 */
export class SourceRegistry {
  private readonly adapters = new Map<SourceId, SourceAdapter>();

  register(adapter: SourceAdapter): this {
    if (!adapter.official) throw new SourcePolicyError(`źródło ${adapter.id}: dozwolone wyłącznie oficjalne API / dane własne (bez scrapingu)`);
    if (this.adapters.has(adapter.id)) throw new SourcePolicyError(`źródło ${adapter.id} zarejestrowane dwukrotnie`);
    this.adapters.set(adapter.id, adapter);
    return this;
  }

  list(): { id: SourceId; kind: SourceAdapter['kind']; costPerCall: number; state: string; reason?: string }[] {
    return [...this.adapters.values()].map((adapter) => ({ id: adapter.id, kind: adapter.kind, costPerCall: adapter.costPerCall, ...adapter.status() }));
  }

  async run(query: SourceQuery, policy: RunPolicy, now: Date = new Date()): Promise<RunResult> {
    const budget = Math.max(0, policy.maxCostUnits ?? 0);
    const order = policy.only ?? [...this.adapters.keys()];
    const records: SourceRecord[] = [];
    const attempts: RunAttempt[] = [];
    let spent = 0;

    for (const id of order) {
      const adapter = this.adapters.get(id);
      if (!adapter) {
        attempts.push({ source: id, outcome: 'skipped', reason: 'not_registered', records: 0, costUnits: 0, durationMs: 0 });
        continue;
      }
      const status = adapter.status();
      const skip = (reason: string) => attempts.push({ source: id, outcome: 'skipped', reason, records: 0, costUnits: 0, durationMs: 0 });
      if (status.state !== 'enabled') { skip(`${status.state}: ${status.reason ?? ''}`.trim()); continue; }
      if (adapter.costPerCall > 0 && policy.allowPaid !== true) { skip('paid_source_requires_approval'); continue; }
      if (spent + adapter.costPerCall > budget && adapter.costPerCall > 0) { skip('budget_exhausted'); continue; }

      const started = Date.now();
      try {
        const found = await adapter.search(query, now);
        const cost = found.reduce((sum, record) => sum + record.cost_units, 0) || adapter.costPerCall;
        spent += cost;
        records.push(...found);
        attempts.push({ source: id, outcome: 'ok', records: found.length, costUnits: cost, durationMs: Date.now() - started });
      } catch (error) {
        // Wywołanie płatne liczy się do budżetu także przy błędzie (żądanie mogło zostać naliczone).
        spent += adapter.costPerCall;
        attempts.push({ source: id, outcome: 'error', reason: error instanceof Error ? error.message : 'error', records: 0, costUnits: adapter.costPerCall, durationMs: Date.now() - started });
      }
    }
    return { records, attempts, costUnits: spent };
  }
}
