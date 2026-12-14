/**
 * Reguły NIE KONTAKTOWAĆ / WSTRZYMANE RĘCZNIE w jednym miejscu.
 * Blokowanie (bramki wysyłki, podgląd, follow-up) używa pełnej listy powodów, w tym blokady ręcznej.
 * Widoki Company 360 rozdzielają je: NIE KONTAKTOWAĆ = wypis lub skarga, WSTRZYMANE RĘCZNIE = blokada ręczna.
 * NOT_INTERESTED nie należy tutaj: to zamknięta okazja (outreach_opportunity_closures), a nie suppression.
 */

/** Powody suppression, które blokują firmę (rekord tożsamości zapisywany dla każdego z nich). `bounce` i `internal_test` są wykluczone. */
export const DO_NOT_CONTACT_REASONS = ['unsubscribed', 'complaint', 'manual_hold'] as const;

export type DoNotContactReason = (typeof DO_NOT_CONTACT_REASONS)[number];

export const isDoNotContactReason = (reason: string): reason is DoNotContactReason =>
  (DO_NOT_CONTACT_REASONS as readonly string[]).includes(reason);

/** Powody pokazywane w widoku NIE KONTAKTOWAĆ: rzeczywisty wypis lub skarga. */
export const DNC_VIEW_REASONS = ['unsubscribed', 'complaint'] as const;

/** Blokada ręczna: firma jest wstrzymana, ale nie prosiła o zaprzestanie kontaktu. */
export const MANUAL_HOLD_REASON = 'manual_hold';

const reasonList = (reasons: readonly string[]): string => reasons.map((reason) => `'${reason}'`).join(', ');

/** Domeny zapisane w tożsamościach (domena firmy i domena e-maila), opcjonalnie tylko dla wybranych powodów. */
const suppressedDomainsSql = (filter: string): string => `
  SELECT si.domain AS d FROM suppressed_identities si WHERE si.domain IS NOT NULL${filter}
  UNION
  SELECT si.email_domain AS d FROM suppressed_identities si WHERE si.email_domain IS NOT NULL${filter}`;

/**
 * Dopasowanie tożsamości, każdy warunek osobno: numer rejestrowy, domena firmy lub domena e-maila (bez dostawców poczty ogólnej),
 * adres Facebooka, nazwa z kodem pocztowym. `prefix` to alias tabeli companies (np. `a.`) albo pusty, gdy zapytanie nie ma aliasu.
 * `reasons` ogranicza dopasowanie do rekordów tożsamości o wskazanych powodach; bez niego działa pełna reguła blokady.
 */
export function identityMatchSql(prefix: string, reasons?: readonly string[]): string {
  const filter = reasons ? ` AND si.reason IN (${reasonList(reasons)})` : '';
  const emailDomain = `identity_domain(NULLIF(split_part(${prefix}email, '@', 2), ''))`;
  return `(
    (${prefix}company_number IS NOT NULL AND ${prefix}company_number IN (
       SELECT si.company_number FROM suppressed_identities si WHERE si.company_number IS NOT NULL${filter}))
    OR (identity_domain(${prefix}domain) IS NOT NULL AND identity_domain(${prefix}domain) IN (${suppressedDomainsSql(filter)}))
    OR (${emailDomain} IS NOT NULL AND ${emailDomain} IN (${suppressedDomainsSql(filter)}))
    OR (identity_facebook(${prefix}facebook_url) IS NOT NULL AND identity_facebook(${prefix}facebook_url) IN (
       SELECT si.facebook_url FROM suppressed_identities si WHERE si.facebook_url IS NOT NULL${filter}))
    OR (${prefix}name_norm IS NOT NULL AND ${prefix}postcode_outward IS NOT NULL AND (${prefix}name_norm, ${prefix}postcode_outward) IN (
       SELECT si.name_norm, si.postcode_outward FROM suppressed_identities si WHERE si.name_norm IS NOT NULL AND si.postcode_outward IS NOT NULL${filter}))
  )`;
}

/** Widok NIE KONTAKTOWAĆ: aktywny wypis lub skarga, także przez tożsamość tych firm. Blokada ręczna tu nie wchodzi. */
export function doNotContactSql(prefix: string): string {
  return `(
    ${prefix}id IN (SELECT cs.company_id FROM contact_suppressions cs WHERE cs.reason IN (${reasonList(DNC_VIEW_REASONS)}) AND cs.company_id IS NOT NULL)
    OR ${identityMatchSql(prefix, DNC_VIEW_REASONS)}
  )`;
}

/** Widok WSTRZYMANE RĘCZNIE: blokada ręczna, która nie jest jednocześnie NIE KONTAKTOWAĆ. Tylko etykieta widoku; blokada działa jak wcześniej. */
export function manualHoldSql(prefix: string): string {
  return `(
    (${prefix}id IN (SELECT cs.company_id FROM contact_suppressions cs WHERE cs.reason = '${MANUAL_HOLD_REASON}' AND cs.company_id IS NOT NULL)
     OR ${identityMatchSql(prefix, [MANUAL_HOLD_REASON])})
    AND NOT ${doNotContactSql(prefix)}
  )`;
}

/** Zapis tożsamości firmy przy objęciu jej blokadą. Rekord zostaje po firmie (nie jest kasowany razem z nią). */
export const RECORD_IDENTITY_SQL = `
  INSERT INTO suppressed_identities (company_id, reason, company_number, domain, email_domain, facebook_url, name_norm, postcode_outward)
  SELECT c.id, $2, c.company_number, identity_domain(c.domain),
         identity_domain(NULLIF(split_part(c.email, '@', 2), '')), identity_facebook(c.facebook_url),
         c.name_norm, c.postcode_outward
    FROM companies c
   WHERE c.id = $1
  ON CONFLICT (company_id) DO NOTHING`;
