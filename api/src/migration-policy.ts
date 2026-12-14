/**
 * Migracje wstrzymane: API nigdy ich nie stosuje i nie zapisuje w schema_migrations.
 * Usunięcie pozycji z tej listy to świadoma decyzja o zastosowaniu migracji.
 */
export const HELD_MIGRATIONS: readonly string[] = [
  '006_outreach_messages.sql',
  '007_outreach_template_approvals.sql',
  // Poczekalnia kandydatów: nie zostanie zastosowana, dopóki właściciel nie zatwierdzi.
  '009_discovery_candidates.sql',
  // Edytowalny szablon e-maila: wersje i aktywacje; wymaga zatwierdzenia przed zastosowaniem.
  '010_outreach_template_versions.sql',
  // Kolejka firm bez e-maila: tylko na kopii do czasu zgody właściciela na produkcję.
  '011_companies_awaiting_contact.sql',
  // Unikalność numeru Companies House (indeks + wyzwalacz między tabelami): wymaga zgody przed produkcją.
  '012_company_number_uniqueness.sql',
  // Tylko firmy z e-mailem w companies (CHECK) + powód no_email_manual w kolejce; stosowana ręcznie po kopii zapasowej.
  '013_email_required.sql',
  // E-maile z przeglądu (bez potwierdzonej strony): stosowana ręcznie po kopii zapasowej.
  '017_email_review.sql',
  // Growth Engine v2 (dowody stron, licznik Brave, rejestr tożsamości): addytywne, stosowane ręcznie po kopii i zgodzie.
  '018_candidate_site_findings.sql',
  '019_search_usage_ledger.sql',
  '020_identity_registry.sql',
  // Claim your business: model i workflow bez publicznego formularza; NIE stosowana (decyzja właściciela).
  '021_business_claims.sql',
  // Lead Intelligence + przebiegi Discovery v2: NIE stosowana (decyzja właściciela).
  '023_growth_leads_discovery_v2.sql',
  // Historia Lead Intelligence (przed/po audycie), tylko dopisywanie: NIE stosowana (decyzja właściciela).
  '024_lead_assessment_history.sql',
  // Ręczne poprawki z Company 360 (human override + dziennik, kolumny trading_name/address_line/instagram_url): NIE stosowana bez zgody.
  '025_company_manual_edits.sql',
  // COMPANY ≠ EMAIL (firma może istnieć bez adresu): stosowana ręcznie po kopii i osobnej zgodzie właściciela.
  '026_company_email_optional.sql',
];

/** Wybiera pliki .sql do zastosowania: posortowane, bez już zastosowanych i bez wstrzymanych. */
export function selectMigrationsToApply(files: readonly string[], applied: ReadonlySet<string>, held: readonly string[]): string[] {
  const heldSet = new Set(held);
  const sorted = [...files].filter((f) => f.endsWith('.sql')).sort();
  return sorted.filter((file) => !applied.has(file) && !heldSet.has(file));
}
