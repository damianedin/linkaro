/**
 * Growth v2 – Source Adapter Framework.
 *
 * Cel Growth Engine: znajdować POTENCJALNYCH KLIENTÓW LINKARO i Tidyrow, a nie same firmy.
 * Każde źródło zwraca ten sam rekord (SourceRecord); Identity Registry łączy rekordy w jedną firmę,
 * a Lead Intelligence ocenia szansę sprzedaży. Kontakt z firmą zawsze wymaga akceptacji człowieka.
 *
 * Zasady twarde (egzekwowane przez SourceRegistry):
 *  - tylko oficjalne API / dane własne / dane podane przez firmę (official=true); brak nieoficjalnego scrapingu;
 *  - źródło płatne (cost_units > 0) działa wyłącznie przy jawnym allowPaid i w budżecie maxCostUnits;
 *  - źródło BLOCKED (brak credentiali, App Review, decyzji o kosztach) nie wykonuje żadnych żądań.
 */

export const SOURCE_IDS = [
  'companies_house',
  'osm',
  'brave',
  'meta',
  'google_places',
  'linkaro',
  'self_registration',
  'claim',
] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

/** Rodzaj źródła: wpływa na koszty i zaufanie. */
export type SourceKind = 'public_register' | 'open_data' | 'paid_search' | 'platform_api' | 'internal' | 'user_submitted';

/** Wspólny rekord źródła (format wymiany – snake_case jak w bazie i API). */
export interface SourceRecord {
  source: SourceId;
  /** Identyfikator w źródle (numer CH, id OSM „node/123”, place_id, id strony FB, uuid LINKARO …). */
  external_id: string;
  legal_name: string | null;
  trading_name: string | null;
  address: string | null;
  postcode: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  facebook: string | null;
  instagram: string | null;
  /** Skąd pochodzi rekord (URL API/rekordu źródłowego, nie strona prywatna). */
  source_url: string | null;
  /** Dowody: krótkie, sprawdzalne stwierdzenia (np. „CH: active, SIC 96020”). */
  evidence: string[];
  /** Zaufanie 0–1 do tożsamości/danych rekordu. */
  confidence: number;
  /** ISO 8601. */
  checked_at: string;
  /** Koszt pozyskania (1 = jedno płatne zapytanie; 0 = darmowe). */
  cost_units: number;
}

export interface SourceQuery {
  name?: string;
  postcode?: string;
  city?: string;
  companyNumber?: string;
  /** Kody SIC / kategorie branżowe (interpretacja zależy od źródła). */
  categories?: string[];
  limit?: number;
  /** Numer strony wyników (od 0) – dla źródeł stronicowanych (CH advanced search). */
  page?: number;
}

export type AdapterState = 'enabled' | 'disabled' | 'blocked';

export interface AdapterStatus {
  state: AdapterState;
  /** Powód stanu innego niż enabled – do panelu i raportu (BLOCKED / NEEDS DAMIAN). */
  reason?: string;
}

export interface SourceAdapter {
  readonly id: SourceId;
  readonly kind: SourceKind;
  /** Tylko oficjalne API, dane własne lub dane podane przez firmę. Rejestr odrzuca adapter z false. */
  readonly official: boolean;
  /** Szacowany koszt jednego wywołania search() w cost_units (0 = darmowe). */
  readonly costPerCall: number;
  status(): AdapterStatus;
  search(query: SourceQuery, now: Date): Promise<SourceRecord[]>;
}

export class SourcePolicyError extends Error {}

const clamp01 = (value: number) => Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
const clean = (value: string | null | undefined): string | null => {
  const trimmed = (value ?? '').replace(/\s+/g, ' ').trim();
  return trimmed === '' ? null : trimmed;
};

/** Buduje poprawny rekord (normalizacja pustych pól, zakres confidence). */
export function sourceRecord(input: Partial<SourceRecord> & Pick<SourceRecord, 'source' | 'external_id'>, now: Date): SourceRecord {
  return {
    source: input.source,
    external_id: input.external_id,
    legal_name: clean(input.legal_name),
    trading_name: clean(input.trading_name),
    address: clean(input.address),
    postcode: clean(input.postcode)?.toUpperCase() ?? null,
    city: clean(input.city),
    phone: clean(input.phone),
    email: clean(input.email)?.toLowerCase() ?? null,
    website: clean(input.website),
    facebook: clean(input.facebook),
    instagram: clean(input.instagram),
    source_url: clean(input.source_url),
    evidence: (input.evidence ?? []).filter((item) => item.trim() !== ''),
    confidence: clamp01(input.confidence ?? 0.5),
    checked_at: input.checked_at ?? now.toISOString(),
    cost_units: Math.max(0, input.cost_units ?? 0),
  };
}
