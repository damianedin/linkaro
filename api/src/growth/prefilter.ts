/**
 * Growth v2: filtr wstępny przed płatnym wyszukiwaniem (Brave).
 *
 * Zasada: filtr NIGDY nie odrzuca firmy definitywnie. Wynik to:
 *  - proceed       – pełne wzbogacanie (darmowe źródła, potem Brave),
 *  - review        – jeden słaby sygnał niskiej wartości: darmowe źródła i Brave dozwolone, ale wynik oznaczony do analizy,
 *  - deprioritize  – sygnał mocny albo co najmniej dwa słabe: tylko darmowe źródła (bez Brave), kandydat zostaje do
 *                    ewentualnej ręcznej decyzji.
 * Znany adres strony (zapisany wcześniej, z OSM, z rejestracji) zawsze daje „proceed”: sprawdzenie jest bezpłatne.
 */

export type PrefilterStatus = 'proceed' | 'review' | 'deprioritize';

export interface PrefilterInput {
  companyStatus?: string | null;
  /** Data założenia (ISO), np. z profilu CH. */
  incorporatedOn?: string | null;
  /** Typ ostatnich rozliczeń z profilu CH (np. „dormant”, „micro-entity”). */
  lastAccountsType?: string | null;
  /** Liczba aktywnych dyrektorów z CH (gdy znana). */
  activeOfficers?: number | null;
  /** Ile innych firm/kandydatów w danych lokalnych ma tę samą siedzibę (pełny kod pocztowy + linia adresu, jeśli jest). */
  sharedAddressCount?: number | null;
  /** Kody SIC kandydata i lista segmentów o niskiej wydajności (np. z pilotów). */
  sicCodes?: readonly string[] | null;
  lowYieldSic?: readonly string[];
  /** Istnieje znany adres strony (zapisany finding, OSM, rejestracja, firma w companies). */
  hasKnownUrl?: boolean;
  now?: Date;
}

export interface PrefilterReason {
  code: string;
  strength: 'strong' | 'weak' | 'info';
  detail?: string;
}

export interface PrefilterResult {
  status: PrefilterStatus;
  allowPaidSearch: boolean;
  reasons: PrefilterReason[];
}

/** Próg wspólnego adresu: ≥ tylu INNYCH firm pod tym samym adresem = adres usługowy (biuro rejestracyjne). */
export const SHARED_ADDRESS_THRESHOLD = 3;
const VERY_NEW_DAYS = 180;

export function evaluatePrefilter(input: PrefilterInput): PrefilterResult {
  const reasons: PrefilterReason[] = [];
  const now = input.now ?? new Date();

  if (input.hasKnownUrl) {
    return { status: 'proceed', allowPaidSearch: false, reasons: [{ code: 'known_url', strength: 'info' }] };
  }

  const status = input.companyStatus?.toLowerCase().trim();
  if (status && status !== 'active') reasons.push({ code: 'not_active', strength: 'strong', detail: status });

  const accounts = input.lastAccountsType?.toLowerCase().trim();
  if (accounts === 'dormant') reasons.push({ code: 'dormant_accounts', strength: 'strong' });

  if (input.incorporatedOn) {
    const created = new Date(input.incorporatedOn);
    if (!Number.isNaN(created.getTime())) {
      const ageDays = (now.getTime() - created.getTime()) / 86_400_000;
      if (ageDays >= 0 && ageDays < VERY_NEW_DAYS) reasons.push({ code: 'very_new_company', strength: 'weak', detail: `${Math.floor(ageDays)}d` });
    }
  }

  if ((input.sharedAddressCount ?? 0) >= SHARED_ADDRESS_THRESHOLD) {
    reasons.push({ code: 'shared_registered_address', strength: 'weak', detail: String(input.sharedAddressCount) });
  }

  if (input.activeOfficers === 1) reasons.push({ code: 'single_officer', strength: 'info' });

  const lowYield = new Set(input.lowYieldSic ?? []);
  if ((input.sicCodes ?? []).length > 0 && (input.sicCodes ?? []).every((sic) => lowYield.has(sic))) {
    reasons.push({ code: 'low_yield_segment', strength: 'weak' });
  }

  const strong = reasons.filter((reason) => reason.strength === 'strong').length;
  const weak = reasons.filter((reason) => reason.strength === 'weak').length;
  if (strong > 0 || weak >= 2) return { status: 'deprioritize', allowPaidSearch: false, reasons };
  if (weak === 1) return { status: 'review', allowPaidSearch: true, reasons };
  return { status: 'proceed', allowPaidSearch: true, reasons };
}
