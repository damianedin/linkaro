/**
 * Growth v2: bezpieczna normalizacja i wyszukiwanie numeru Companies House na stronie.
 *
 * Numer CH ma postać prefiks + cyfry (łącznie 8 znaków): SC900012 (Szkocja), NI900013 (Irlandia Płn.), OC900014 (LLP),
 * albo same 8 cyfr (Anglia i Walia), np. 01234567. Na stronach firm często występuje bez prefiksu lub bez zer
 * wiodących („Registered in Scotland No 900012”, „Company No. 1234567”).
 *
 * Zasada bezpieczeństwa: numer z prefiksem (SC 900012 / SC900012) jest dowodem sam w sobie. Numer BEZ prefiksu liczy się
 * tylko wtedy, gdy stoi w kontekście rejestrowym („registered”, „company no/number”, „registration number”), a dla
 * jurysdykcji innej niż Anglia i Walia dodatkowo obok słowa jurysdykcji zgodnej z prefiksem (np. „Scotland” dla SC).
 * Same cyfry w telefonie, cenie lub kodzie nie są nigdy dopasowaniem: tekst jest dzielony na całe tokeny.
 */

export type Jurisdiction = 'scotland' | 'northern_ireland' | 'england_wales';

export interface ChNumber {
  /** Postać kanoniczna (8 znaków, wielkie litery): SC900012, 01234567. */
  canonical: string;
  /** Prefiks literowy (pusty dla Anglii i Walii). */
  prefix: string;
  /** Cyfry bez zer wiodących (np. 140947, 1234567). */
  significant: string;
  /** Cyfry z dopełnieniem do pełnej długości numeru (np. 140947, 01234567). */
  padded: string;
  jurisdiction: Jurisdiction;
}

const PREFIX_JURISDICTION: Record<string, Jurisdiction> = {
  SC: 'scotland',
  SO: 'scotland',
  SL: 'scotland',
  SP: 'scotland',
  SA: 'scotland',
  SF: 'scotland',
  SZ: 'scotland',
  NI: 'northern_ireland',
  NC: 'northern_ireland',
  NF: 'northern_ireland',
  NL: 'northern_ireland',
  R: 'northern_ireland',
  OC: 'england_wales',
  LP: 'england_wales',
  IP: 'england_wales',
  FC: 'england_wales',
  CE: 'england_wales',
  CS: 'scotland',
  CN: 'northern_ireland',
};

/** Normalizuje numer CH; zwraca null dla wartości, które nie są numerem (puste, same zera, zły kształt). */
export function normalizeChNumber(raw: string | null | undefined): ChNumber | null {
  if (!raw) return null;
  const compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const match = /^([A-Z]{1,2})?(\d{1,8})$/.exec(compact);
  if (!match) return null;
  const prefix = match[1] ?? '';
  const digits = match[2] ?? '';
  const width = 8 - prefix.length;
  if (digits.length > width) return null;
  const significant = digits.replace(/^0+/, '');
  if (significant.length < 4) return null;
  const jurisdiction = prefix === '' ? 'england_wales' : PREFIX_JURISDICTION[prefix];
  if (!jurisdiction) return null;
  const padded = significant.padStart(width, '0');
  return { canonical: `${prefix}${padded}`, prefix, significant, padded, jurisdiction };
}

/** Czy dwa zapisy oznaczają ten sam numer po normalizacji (SC900012 ≡ sc 900012). Bez prefiksu tylko w tej samej jurysdykcji. */
export function sameChNumber(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeChNumber(a);
  const right = normalizeChNumber(b);
  return left !== null && right !== null && left.canonical === right.canonical;
}

export type NumberMatchKind = 'prefixed' | 'bare_registered' | 'bare_context';

export interface NumberOccurrence {
  kind: NumberMatchKind;
  /** Pozycja w znormalizowanym tekście (do sprawdzania odległości od nazwy). */
  position: number;
}

export interface NumberScan {
  occurrences: NumberOccurrence[];
  /** Inne numery w kontekście rejestrowym (np. numer innej spółki na stronie grupy). */
  foreignNumbers: string[];
}

const CONTEXT_WINDOW = 80;
const JURISDICTION_WINDOW = 120;

const JURISDICTION_WORDS: Record<Jurisdiction, RegExp> = {
  scotland: /\bscotland\b/,
  northern_ireland: /\bnorthern ireland\b/,
  england_wales: /\b(england|wales)\b/,
};

function hasRegistrationContext(text: string, position: number): boolean {
  const before = text.slice(Math.max(0, position - CONTEXT_WINDOW), position);
  return /\b(registered|registration|company (no|number|reg)|companies house|reg no|co no|company registration)\b/.test(before);
}

function jurisdictionAround(text: string, position: number): Jurisdiction[] {
  const window = text.slice(Math.max(0, position - JURISDICTION_WINDOW), position + JURISDICTION_WINDOW);
  const found: Jurisdiction[] = [];
  for (const [jurisdiction, pattern] of Object.entries(JURISDICTION_WORDS) as Array<[Jurisdiction, RegExp]>) {
    if (pattern.test(window)) found.push(jurisdiction);
  }
  return found;
}

/**
 * Szuka numeru w tekście znormalizowanym przez pageText (małe litery, [a-z0-9 ], pojedyncze spacje).
 * Zwraca wystąpienia z rodzajem dopasowania i obce numery w kontekście rejestrowym.
 */
export function scanChNumber(normalizedText: string, number: ChNumber): NumberScan {
  const occurrences: NumberOccurrence[] = [];
  const prefix = number.prefix.toLowerCase();
  const digitsAlternatives = [...new Set([number.padded, number.significant])].join('|');

  if (prefix !== '') {
    const prefixed = new RegExp(`(?:^| )${prefix} ?(?:${digitsAlternatives})(?= |$)`, 'g');
    for (const match of normalizedText.matchAll(prefixed)) {
      occurrences.push({ kind: 'prefixed', position: (match.index ?? 0) + (match[0].startsWith(' ') ? 1 : 0) });
    }
  }

  const bare = new RegExp(`(?:^| )(?:${digitsAlternatives})(?= |$)`, 'g');
  for (const match of normalizedText.matchAll(bare)) {
    const position = (match.index ?? 0) + (match[0].startsWith(' ') ? 1 : 0);
    // Wystąpienie poprzedzone prefiksem zostało już policzone jako „prefixed”.
    if (prefix !== '' && normalizedText.slice(Math.max(0, position - prefix.length - 1), position).trim() === prefix) continue;
    if (!hasRegistrationContext(normalizedText, position)) continue;
    const jurisdictions = jurisdictionAround(normalizedText, position);
    const matchesJurisdiction = jurisdictions.includes(number.jurisdiction);
    const conflictingJurisdiction = jurisdictions.length > 0 && !matchesJurisdiction;
    if (conflictingJurisdiction) continue;
    // Dla Anglii i Walii pełne 8 cyfr (z zerami) to postać kanoniczna numeru, a nie skrót.
    const canonicalWithoutPrefix = prefix === '' && match[0].trim() === number.padded;
    const kind: NumberMatchKind = matchesJurisdiction || canonicalWithoutPrefix ? 'bare_registered' : 'bare_context';
    occurrences.push({ kind, position });
  }

  return { occurrences, foreignNumbers: findForeignNumbers(normalizedText, number) };
}

const FOREIGN_NUMBER = /(?:registered|registration|company)(?: in [a-z ]{4,30})?(?: company)? (?:no|number|reg|registration number|nr)? ?((?:sc|ni|oc|so|nc|r) ?\d{5,8}|\d{6,8})(?= |$)/g;

function findForeignNumbers(text: string, number: ChNumber): string[] {
  const foreign = new Set<string>();
  for (const match of text.matchAll(FOREIGN_NUMBER)) {
    const raw = match[1] ?? '';
    const candidate = normalizeChNumber(raw);
    if (!candidate) continue;
    const same =
      candidate.canonical === number.canonical ||
      // Zapis bez prefiksu tych samych cyfr (np. „140947” przy SC900012) nie jest obcym numerem.
      (!/[a-z]/.test(raw) && candidate.significant === number.significant);
    if (!same) foreign.add(candidate.canonical);
  }
  return [...foreign];
}

// Eksport do testów jednostkowych reguły kontekstu.
export const __test = { hasRegistrationContext, jurisdictionAround };
