import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Config {
  readonly port: number;
  readonly dbHost: string;
  readonly dbPort: number;
  readonly dbName: string;
  readonly dbUser: string;
  readonly dbPassword: string;
  readonly adminPassword: string;
  readonly ingestToken: string;
  /** Klucz Companies House API. NULL dopóki sekret nie jest zamontowany; zadania `companies_house` wtedy czekają w kolejce. */
  readonly companiesHouseApiKey: string | null;
  /** Dane testowe (fixture) tylko przy jawnym ENABLE_FIXTURE_SOURCE=true; domyślnie wyłączone. */
  readonly fixtureSourceEnabled: boolean;
  /** Klucz Tavily (plan darmowy, sekret tavily_api_key). NULL = wyszukiwarka wyłączona, brak wywołań. */
  readonly tavilyApiKey: string | null;
  /** TAVILY_ENABLED=true włącza wyszukiwarkę; brak zmiennej lub inna wartość = wyłączona (zero wywołań, także /usage). */
  readonly tavilyEnabled: boolean;
  /** Klucz Brave Search (sekret brave_search_api_key, poza projektem). NULL = brak wyszukiwarki Brave, zero wywołań. */
  readonly braveSearchApiKey: string | null;
  /** Wspólny budżet Brave (wszystkie ścieżki): wyłącznik, limit miesięczny i dzienny. */
  readonly brave?: { enabled: boolean; monthlyLimit: number; dailyLimit: number };
  /** LEGAL_RULES_APPROVED: dopóki nie jest „true”, kod kontaktu blokuje każdą wysyłkę. */
  readonly legalRulesApproved: boolean;
  readonly migrationsDir: string;
  readonly panelHtmlPath: string;
  /** Codzienne zlecenie Companies House tworzone przez n8n (POST /api/discovery/auto). */
  readonly autoDiscovery: AutoDiscoveryConfig;
  /**
   * GROWTH_V2_ENABLED=true: trwały licznik Brave w bazie (wymaga migracji 019). Domyślnie wyłączone.
   * Włączenie bez zastosowanej migracji zatrzymuje Brave (fail closed), nie generuje zapytań.
   */
  readonly growthV2Enabled?: boolean;
  /**
   * GROWTH_V2_READONLY_API=true: tylko trasy odczytu /api/growth/* (admin), bez licznika Brave i bez zapisów.
   * Pozwala aktywować panel/metryki niezależnie od GROWTH_V2_ENABLED. Domyślnie wyłączone.
   */
  readonly growthV2ReadonlyApi?: boolean;
}

export interface AutoDiscoveryConfig {
  sicCodes: string[];
  regionFilter: string | null;
  targetCount: number;
}

/** Domyślnie: sprzątanie (81210, 81300) i instalacje elektryczne/hydrauliczne (43210, 43220) w Szkocji. */
export const DEFAULT_AUTO_DISCOVERY: AutoDiscoveryConfig = {
  sicCodes: ['81210', '81300', '43210', '43220'],
  regionFilter: 'Scotland',
  targetCount: 20,
};

/** Odczyt ustawień z AUTO_DISCOVERY_SIC_CODES, AUTO_DISCOVERY_REGION i AUTO_DISCOVERY_TARGET; błędne wartości = domyślne. */
export function parseAutoDiscovery(env: Record<string, string | undefined>): AutoDiscoveryConfig {
  const codes = (env.AUTO_DISCOVERY_SIC_CODES ?? '')
    .split(',')
    .map((code) => code.trim())
    .filter((code) => /^\d{5}$/.test(code));
  const region = env.AUTO_DISCOVERY_REGION?.trim();
  const target = Number(env.AUTO_DISCOVERY_TARGET);
  return {
    sicCodes: codes.length > 0 ? [...new Set(codes)].slice(0, 20) : DEFAULT_AUTO_DISCOVERY.sicCodes,
    regionFilter: region === undefined ? DEFAULT_AUTO_DISCOVERY.regionFilter : region.length >= 2 ? region.slice(0, 100) : null,
    targetCount: Number.isInteger(target) && target >= 1 && target <= 500 ? target : DEFAULT_AUTO_DISCOVERY.targetCount,
  };
}

const SECRETS_DIR = '/run/secrets';

function readSecretFile(name: string): string {
  return readFileSync(join(SECRETS_DIR, name), 'utf8').trim();
}

/** Odczyt wymaganego sekretu z pliku montowanego przez Docker Compose. */
function readSecret(name: string): string {
  const value = readSecretFile(name);
  if (value.length < 16) {
    throw new Error(`Sekret ${name} ma zbyt krótką wartość`);
  }
  return value;
}

/** Odczyt opcjonalnego sekretu: brak pliku oznacza „nie skonfigurowano”, a nie błąd startu. */
function readOptionalSecret(name: string): string | null {
  if (!existsSync(join(SECRETS_DIR, name))) return null;
  const value = readSecretFile(name);
  return value.length >= 8 ? value : null;
}

/** Tavily działa wyłącznie przy dosłownej wartości „true”; wszystko inne (także brak zmiennej) oznacza wyłączone. */
export function parseTavilyEnabled(value: string | undefined): boolean {
  return value === 'true';
}

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = raw === undefined || raw.trim() === '' ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Nieprawidłowy limit Brave: ${raw}`);
  return value;
}

export function loadConfig(): Config {
  return {
    port: 8787,
    dbHost: process.env.DB_HOST ?? 'postgres',
    dbPort: Number(process.env.DB_PORT ?? 5432),
    dbName: process.env.DB_NAME ?? 'mala_baza',
    dbUser: process.env.DB_USER ?? 'mala_owner',
    dbPassword: readSecret('postgres_password'),
    adminPassword: readSecret('admin_password'),
    ingestToken: readSecret('ingest_token'),
    companiesHouseApiKey: readOptionalSecret('companies_house_api_key'),
    fixtureSourceEnabled: process.env.ENABLE_FIXTURE_SOURCE === 'true',
    tavilyApiKey: readOptionalSecret('tavily_api_key'),
    tavilyEnabled: parseTavilyEnabled(process.env.TAVILY_ENABLED),
    braveSearchApiKey: readOptionalSecret('brave_search_api_key'),
    brave: {
      enabled: process.env.BRAVE_ENABLED !== 'false',
      monthlyLimit: boundedInt(process.env.BRAVE_MONTHLY_LIMIT, 900, 0, 900),
      dailyLimit: boundedInt(process.env.BRAVE_DAILY_LIMIT, 40, 0, 900),
    },
    legalRulesApproved: process.env.LEGAL_RULES_APPROVED === 'true',
    migrationsDir: '/app/migrations',
    panelHtmlPath: '/app/public/index.html',
    autoDiscovery: parseAutoDiscovery(process.env),
    growthV2Enabled: process.env.GROWTH_V2_ENABLED === 'true',
    growthV2ReadonlyApi: process.env.GROWTH_V2_READONLY_API === 'true',
  };
}
