/**
 * Filtr źródła dla listy firm. Domyślnie „real” = wszystkie rzeczywiste firmy (bez fixture).
 * Dane fixture trafiają na listę wyłącznie po jawnym wskazaniu source=fixture.
 */
export const COMPANY_SOURCES = ['real', 'legacy_base', 'companies_house', 'manual', 'fixture'] as const;
export type CompanySource = (typeof COMPANY_SOURCES)[number];

export const FIXTURE_SOURCE_CODE = 'fixture';

export interface SourceClause {
  sql: string;
  params: string[];
}

/** Buduje warunek SQL dla kolumny source_code; `placeholder` to np. "$3". */
export function sourceClause(source: CompanySource, placeholder: string): SourceClause {
  if (source === 'real') return { sql: `source_code <> '${FIXTURE_SOURCE_CODE}'`, params: [] };
  return { sql: `source_code = ${placeholder}`, params: [source] };
}

/** Czy źródło jest danymi testowymi (fixture). Używane przez endpointy wymagające zakazu zmian. */
export function isFixtureSource(sourceCode: string | null | undefined): boolean {
  return sourceCode === FIXTURE_SOURCE_CODE;
}
