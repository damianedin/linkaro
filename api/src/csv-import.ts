import type pg from 'pg';
import { createHash } from 'node:crypto';
import { insertCompany } from './companies.js';
import { findManualDuplicates, manualCompanyBody, toCompanyInput, type DuplicateMatch, type ManualCompanyBody } from './manual-company.js';
import { normalizeEmail } from './normalize.js';

export const CSV_MAX_ROWS = 500;
export const CSV_MAX_BYTES = 2 * 1024 * 1024;

export const IMPORT_FIELDS = ['name', 'email', 'website', 'facebook', 'phone', 'city', 'postcode', 'company_number', 'industry', 'notes'] as const;
export type Field = (typeof IMPORT_FIELDS)[number];

/** Dopasowanie pól bazy do numerów kolumn pliku (indeks od 0). Brak wpisu = pole nieimportowane. */
export type ColumnMapping = Partial<Record<Field, number>>;

/** Nagłówki rozpoznawane automatycznie: bez wielkości liter, spacji, znaków specjalnych i diakrytyków. */
const HEADER_ALIASES: Record<Field, string[]> = {
  name: ['name', 'nazwa', 'nazwafirmy', 'company', 'companyname', 'firma', 'businessname', 'nazwaspolki', 'organisation', 'organization'],
  email: ['email', 'mail', 'adresemail', 'emailaddress', 'epost', 'mailfirmowy', 'emailfirmowy'],
  website: ['website', 'www', 'strona', 'stronawww', 'url', 'web', 'webpage', 'domain', 'domena'],
  facebook: ['facebook', 'fb', 'stronafb', 'stronafacebook', 'facebookurl', 'facebookpage', 'fbpage', 'fburl', 'profilfb', 'profilfacebook', 'facebookprofile'],
  phone: ['phone', 'telefon', 'tel', 'phonenumber', 'nrtelefonu', 'numertelefonu', 'telephone'],
  city: ['city', 'miasto', 'town', 'miejscowosc', 'location'],
  postcode: ['postcode', 'kodpocztowy', 'kod', 'postalcode', 'zip', 'postcodeuk'],
  company_number: ['companynumber', 'numerfirmy', 'crn', 'companieshouse', 'numercompanieshouse', 'numerrejestrowy', 'registrationnumber'],
  industry: ['industry', 'branza', 'sector', 'sektor', 'category', 'kategoria'],
  notes: ['notes', 'notatki', 'notatka', 'note', 'uwagi', 'comments', 'komentarz'],
};

export const FIELD_LABEL: Record<Field, string> = {
  name: 'Nazwa firmy *',
  email: 'E-mail firmowy',
  website: 'Strona WWW',
  facebook: 'Strona FB',
  phone: 'Telefon',
  city: 'Miasto',
  postcode: 'Kod pocztowy',
  company_number: 'Numer Companies House',
  industry: 'Branża',
  notes: 'Notatka',
};

function headerKey(raw: string): string {
  return raw.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ł/gi, 'l').toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function mapHeader(raw: string): Field | null {
  const key = headerKey(raw);
  for (const field of IMPORT_FIELDS) {
    if (HEADER_ALIASES[field].includes(key)) return field;
  }
  return null;
}

/** Dopasowanie automatyczne: pierwsza kolumna pasująca do pola. */
export function autoMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  headers.forEach((header, index) => {
    const field = mapHeader(header);
    if (field && mapping[field] === undefined) mapping[field] = index;
  });
  return mapping;
}

/** Parser CSV (RFC 4180): cudzysłowy, "" w polu, nowe linie w cudzysłowie, separator , ; lub tab. */
export function splitCsv(text: string, separator: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === separator) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

export function detectSeparator(headerLine: string): string {
  const counts = [',', ';', '\t'].map((sep) => ({ sep, n: headerLine.split(sep).length }));
  counts.sort((a, b) => b.n - a.n);
  return counts[0]!.n > 1 ? counts[0]!.sep : ',';
}

export interface ParsedRow {
  line: number;
  body: ManualCompanyBody | null;
  errors: string[];
  raw: Partial<Record<Field, string>>;
}

export interface ParsedCsv {
  rows: ParsedRow[];
  headers: string[];
  mapping: ColumnMapping;
  /** Brak dopasowanej kolumny z nazwą: trzeba wybrać ją ręcznie. */
  needsMapping: boolean;
  unknownHeaders: string[];
  error: string | null;
}

/** Ile wierszy uzupełnia (podgląd) albo uzupełniło (zapis) Stronę FB firmy, która już jest w bazie. */
export interface FacebookFillCount {
  facebook_filled: number;
}

export function emptyCounts(): Record<RowOutcome, number> {
  return { new: 0, possible_duplicate: 0, blocked: 0, invalid: 0, existing: 0 };
}

/**
 * Zamienia tekst CSV na zwalidowane wiersze. `mapping` (opcjonalny) nadpisuje dopasowanie automatyczne.
 * Nic nie zapisuje.
 */
export function parseCompaniesCsv(input: string, mapping?: ColumnMapping): ParsedCsv {
  const empty = (error: string | null, headers: string[] = [], effective: ColumnMapping = {}): ParsedCsv => ({
    rows: [], headers, mapping: effective, needsMapping: false, unknownHeaders: [], error,
  });
  const text = input.replace(/^﻿/, '');
  if (Buffer.byteLength(text, 'utf8') > CSV_MAX_BYTES) return empty('Plik jest za duży (limit 2 MB).');
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const table = splitCsv(text, detectSeparator(firstLine));
  if (table.length === 0) return empty('Plik jest pusty.');
  const headers = table[0]!.map((cell) => cell.trim());
  if (table.length < 2) return empty('Plik zawiera nagłówek, ale brak wierszy z danymi.', headers);

  const effective = mapping ?? autoMapping(headers);
  const usedColumns = new Set(Object.values(effective));
  const unknownHeaders = headers.filter((header, index) => header !== '' && !usedColumns.has(index));
  if (effective.name === undefined) {
    return { rows: [], headers, mapping: effective, needsMapping: true, unknownHeaders, error: null };
  }
  const dataRows = table.slice(1);
  if (dataRows.length > CSV_MAX_ROWS) {
    return { ...empty(`Za dużo wierszy: ${dataRows.length} (limit ${CSV_MAX_ROWS}).`, headers, effective), unknownHeaders };
  }

  const seenEmail = new Map<string, number>();
  const seenNumber = new Map<string, number>();
  const rows = dataRows.map((cells, index): ParsedRow => {
    const line = index + 2;
    const raw: Partial<Record<Field, string>> = {};
    for (const field of IMPORT_FIELDS) {
      const column = effective[field];
      if (column !== undefined) raw[field] = (cells[column] ?? '').trim();
    }
    const parsed = manualCompanyBody.safeParse({ ...raw, name: raw.name ?? '' });
    if (!parsed.success) {
      const errors = parsed.error.issues.map((issue) => {
        const field = String(issue.path[0] ?? '');
        return field === 'name' ? 'brak nazwy firmy' : `${FIELD_LABEL[field as Field] ?? field}: ${issue.message}`;
      });
      return { line, body: null, errors, raw };
    }
    const body = parsed.data;
    const errors: string[] = [];
    const email = body.email ? normalizeEmail(body.email) : null;
    if (email) {
      if (seenEmail.has(email)) errors.push(`ten sam e-mail co w wierszu ${seenEmail.get(email)}`);
      else seenEmail.set(email, line);
    }
    const number = body.company_number?.toUpperCase();
    if (number) {
      if (seenNumber.has(number)) errors.push(`ten sam numer co w wierszu ${seenNumber.get(number)}`);
      else seenNumber.set(number, line);
    }
    return { line, body: errors.length ? null : body, errors, raw };
  });
  return { rows, headers, mapping: effective, needsMapping: false, unknownHeaders, error: null };
}

export type RowOutcome = 'new' | 'possible_duplicate' | 'blocked' | 'invalid' | 'existing';

export interface RowResult {
  line: number;
  name: string;
  email: string | null;
  outcome: RowOutcome;
  messages: string[];
  duplicates: Array<Pick<DuplicateMatch, 'name' | 'match_reason' | 'verdict'>>;
}

/** Stały identyfikator wiersza: ponowne wgranie tego samego pliku nie tworzy kopii. */
export function csvSourceRef(body: ManualCompanyBody): string {
  const key = [body.name, body.email, body.website, body.company_number, body.postcode].map((v) => (v ?? '').trim().toLowerCase()).join('|');
  return `csv-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

function shortDuplicates(list: DuplicateMatch[]) {
  return list.slice(0, 3).map((d) => ({ name: d.name, match_reason: d.match_reason, verdict: d.verdict }));
}

export interface ImportSummary extends FacebookFillCount {
  rows: RowResult[];
  counts: Record<RowOutcome, number>;
  saved: number;
}

/**
 * Firma z pliku już jest w bazie (lub w kolejce): uzupełnia jej Stronę FB, tylko gdy pole jest puste.
 * Istniejąca wartość nigdy nie jest nadpisywana; dane testowe (fixture) są pomijane. Zwraca true, gdy pole jest/było do uzupełnienia.
 */
async function fillFacebookOfExisting(client: pg.PoolClient, companyId: string, facebookUrl: string, commit: boolean): Promise<boolean> {
  const current = await client.query<{ facebook_url: string | null; source_code: string }>(
    `SELECT facebook_url, source_code FROM companies WHERE id = $1
     UNION ALL SELECT facebook_url, source_code FROM companies_awaiting_contact WHERE id = $1 LIMIT 1`,
    [companyId],
  );
  const row = current.rows[0];
  if (!row || row.facebook_url !== null || row.source_code === 'fixture') return false;
  if (commit) {
    await client.query('UPDATE companies SET facebook_url = $2, updated_at = now() WHERE id = $1 AND facebook_url IS NULL', [companyId, facebookUrl]);
    await client.query('UPDATE companies_awaiting_contact SET facebook_url = $2, updated_at = now() WHERE id = $1 AND facebook_url IS NULL', [companyId, facebookUrl]);
  }
  return true;
}

/**
 * Podgląd (`commit=false`, tylko odczyt) albo zapis (`commit=true`). Zapis: jedna transakcja, SAVEPOINT na wiersz.
 * Firmy z e-mailem trafiają do bazy od razu jako potwierdzone (migracja 014), bez wysyłki; bez e-maila jako 'pending' (026).
 * Pewne duplikaty nigdy nie są zapisywane, podobne tylko gdy `includePossible`.
 */
export async function runCsvImport(
  client: pg.PoolClient,
  parsed: ParsedCsv,
  options: { commit: boolean; includePossible: boolean },
): Promise<ImportSummary> {
  const counts = emptyCounts();
  const rows: RowResult[] = [];
  let saved = 0;
  let facebookFilled = 0;
  const fillMessage = options.commit ? 'uzupełniono Stronę FB' : 'uzupełni Stronę FB';
  for (const row of parsed.rows) {
    const name = row.body?.name ?? row.raw.name ?? '';
    const email = row.body?.email ?? row.raw.email ?? null;
    if (!row.body) {
      counts.invalid += 1;
      rows.push({ line: row.line, name, email, outcome: 'invalid', messages: row.errors, duplicates: [] });
      continue;
    }
    const body = row.body;
    const sourceRef = csvSourceRef(body);
    const facebookUrl = toCompanyInput(body, sourceRef).facebookUrl ?? null;
    const already = await client.query<{ id: string }>(
      `SELECT id FROM companies WHERE source_code = 'manual' AND source_ref = $1
       UNION ALL SELECT id FROM companies_awaiting_contact WHERE source_code = 'manual' AND source_ref = $1 LIMIT 1`,
      [sourceRef],
    );
    const existingId = already.rows[0]?.id;
    if (existingId) {
      counts.existing += 1;
      const messages = ['już zaimportowana wcześniej'];
      if (facebookUrl && (await fillFacebookOfExisting(client, existingId, facebookUrl, options.commit))) {
        facebookFilled += 1;
        messages.push(fillMessage);
      }
      rows.push({ line: row.line, name, email, outcome: 'existing', messages, duplicates: [] });
      continue;
    }
    const duplicates = await findManualDuplicates(client, body);
    const confirmed = duplicates.filter((d) => d.verdict === 'confirmed');
    let outcome: RowOutcome = 'new';
    if (confirmed.length) outcome = 'blocked';
    else if (duplicates.length && !options.includePossible) outcome = 'possible_duplicate';

    if (options.commit && outcome === 'new') {
      await client.query('SAVEPOINT csv_row');
      try {
        const result = await insertCompany(client, toCompanyInput(body, sourceRef));
        if (!result.inserted) outcome = result.skipped === 'queued' || result.skipped === 'duplicate' ? 'blocked' : 'existing';
        await client.query('RELEASE SAVEPOINT csv_row');
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT csv_row');
        if ((error as { code?: string }).code !== '23505') throw error;
        outcome = 'blocked';
      }
      if (outcome === 'new') saved += 1;
    }
    counts[outcome] += 1;
    const messages = outcome === 'blocked' ? ['ta firma już jest w bazie'] : outcome === 'possible_duplicate' ? ['podobna firma w bazie, do sprawdzenia'] : [];
    // Pewny duplikat jednej firmy: plik może dostarczyć jej brakującą Stronę FB.
    const target = confirmed.length === 1 ? confirmed[0] : undefined;
    if (outcome === 'blocked' && facebookUrl && target && (await fillFacebookOfExisting(client, target.id, facebookUrl, options.commit))) {
      facebookFilled += 1;
      messages.push(fillMessage);
    }
    rows.push({ line: row.line, name, email, outcome, messages, duplicates: shortDuplicates(duplicates) });
  }
  return { rows, counts, saved, facebook_filled: facebookFilled };
}
