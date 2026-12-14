import type pg from 'pg';
import { stableFirmId } from './approved-leads-export.js';

/**
 * Company 360 – strona LINKARO (TYLKO ODCZYT, jedna transakcja READ ONLY).
 * Zwraca surowe rekordy potrzebne do złożenia profilu firmy po stronie agregatora (Tidyrow), bez kopiowania ich do drugiej bazy:
 * firmy, kandydaci discovery z najlepszym znaleziskiem strony, oceny Lead Intelligence (wszystkie statusy HUMAN_APPROVAL),
 * propozycje scaleń tożsamości i zużycie budżetu wyszukiwarki. Dane kontaktowe są tylko do wglądu w panelu (żadnej wysyłki).
 */

export interface Company360Source {
  version: 1;
  generated_at: string;
  companies: Array<Record<string, unknown>>;
  candidates: Array<Record<string, unknown>>;
  leads: Array<Record<string, unknown>>;
  /** Historia Lead Intelligence (migracja 024): przed audytem → po audycie, tylko dopisywanie. Pusta, gdy brak tabeli. */
  lead_history: Array<Record<string, unknown>>;
  merge_proposals: Array<Record<string, unknown>>;
  /** Ręczne poprawki z Company 360 (migracja 025, tylko dopisywanie). Pusta, gdy brak tabeli. */
  manual_edits: Array<Record<string, unknown>>;
  contact_conflicts: Array<Record<string, unknown>>;
  search_budget: { month: string; brave_units: number };
  auto_send: unknown;
}

export async function loadCompany360Source(pool: pg.Pool, now: Date = new Date()): Promise<Company360Source> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const companies = (await client.query(
      `SELECT c.id, c.name, c.company_number, c.website, c.website_status, c.website_source_url, c.website_retrieved_at, c.domain,
              c.email, c.phone, c.facebook_url, c.presence_class, c.city, c.postcode, c.source_code, c.source_url, c.status,
              c.verification_status, c.enrichment_status, c.sic_codes, c.industry_label, c.created_at, c.updated_at,
              to_jsonb(c)->>'trading_name' AS trading_name, to_jsonb(c)->>'address_line' AS address_line, to_jsonb(c)->>'instagram_url' AS instagram_url,
              to_jsonb(c)->>'contact_form_url' AS contact_form_url, to_jsonb(c)->>'preferred_contact' AS preferred_contact, c.country_code::text AS country_code,
              f.url AS finding_url, f.level AS finding_level, f.score AS finding_score, f.source AS finding_source, f.last_checked_at AS finding_checked_at,
              f.evidence->'hard' AS finding_hard, f.evidence->'blockers' AS finding_blockers
         FROM companies c
         LEFT JOIN LATERAL (SELECT url, level, score, source, last_checked_at, evidence FROM candidate_site_findings
                             WHERE company_id = c.id ORDER BY score DESC, last_checked_at DESC LIMIT 1) f ON true
        ORDER BY c.name`,
    )).rows;
    const candidates = (await client.query(
      `SELECT d.id, d.name, d.company_number, d.status, d.promoted_company_id, d.source_code, d.source_url, d.retrieved_at,
              d.city, d.postcode, d.address_line, d.presence_class, d.prefilter_status, d.prefilter_reasons, d.updated_at,
              f.url AS finding_url, f.level AS finding_level, f.score AS finding_score, f.source AS finding_source, f.last_checked_at AS finding_checked_at,
              f.evidence->'hard' AS finding_hard, f.evidence->'blockers' AS finding_blockers
         FROM discovery_candidates d
         LEFT JOIN LATERAL (SELECT url, level, score, source, last_checked_at, evidence FROM candidate_site_findings
                             WHERE candidate_id = d.id ORDER BY score DESC, last_checked_at DESC LIMIT 1) f ON true
        ORDER BY d.name`,
    )).rows;
    const leads = (await client.query<Record<string, unknown> & { identity_key: string; website: string | null }>(
      `SELECT id::text AS id, identity_key, company_id, candidate_id, display_name, ch_number, website, facebook, presence_class,
              potential_tidyrow_website_lead, tidyrow_lead_score, lead_reasons, recommended_service, recommended_package,
              estimated_price_from, human_approval_required, basis, website_health, sources, approval_status, decided_by,
              decided_at, assessed_at
         FROM lead_assessments ORDER BY tidyrow_lead_score DESC, id`,
    )).rows.map((lead) => ({ ...lead, tidyrow_firm_id: lead.website ? stableFirmId(lead.identity_key) : null }));
    const hasHistory = (await client.query<{ t: string | null }>(`SELECT to_regclass('lead_assessment_history')::text AS t`)).rows[0]?.t != null;
    const leadHistory = hasHistory ? (await client.query(
      `SELECT lead_assessment_id::text AS lead_id, phase, tidyrow_lead_score AS score, lead_reasons AS reasons, recommended_service, recommended_package AS package,
              price_from_gbp AS price_from, price_source, source, audit_firm_id, audit_id, audit_score, audit_date, recorded_by, recorded_at
         FROM lead_assessment_history ORDER BY lead_assessment_id, recorded_at, id`,
    )).rows : [];
    // Ręczne poprawki (migracja 025): provenance pól firmy dla Company 360. Pusta lista, gdy migracja niezastosowana.
    const hasManual = (await client.query<{ t: string | null }>(`SELECT to_regclass('company_manual_edits')::text AS t`)).rows[0]?.t != null;
    const manualEdits = hasManual ? (await client.query(
      `SELECT company_id, field, kind, old_value, new_value, evidence, source, changed_by, changed_at
         FROM company_manual_edits ORDER BY company_id, id`,
    )).rows : [];
    // Konflikty enrichmentu: automat znalazł inną wartość i jej nie zapisał (pokazywane obok wartości ręcznej).
    const contactConflicts = (await client.query(
      `SELECT company_id, field, old_value, new_value, source_url, retrieved_at FROM company_contact_history WHERE action = 'conflict' ORDER BY retrieved_at`,
    )).rows;
    const mergeProposals = (await client.query(
      `SELECT p.id, p.reason, p.status, p.created_at,
              (SELECT array_agg(k.key_type || ':' || k.key_value) FROM company_identity_keys k WHERE k.identity_id IN (p.identity_low, p.identity_high)) AS keys
         FROM identity_merge_proposals p WHERE p.status = 'pending'`,
    )).rows;
    const month = now.toISOString().slice(0, 7);
    const brave = (await client.query<{ units: string }>(
      `SELECT coalesce(sum(units), 0)::text AS units FROM search_usage WHERE provider = 'brave' AND usage_month = $1`,
      [month],
    )).rows[0];
    const autoSend = (await client.query<{ value: unknown }>(`SELECT value FROM app_settings WHERE key = 'auto_send'`)).rows[0];
    await client.query('ROLLBACK');
    return {
      version: 1,
      generated_at: now.toISOString(),
      companies,
      candidates,
      leads,
      lead_history: leadHistory,
      manual_edits: manualEdits,
      contact_conflicts: contactConflicts,
      merge_proposals: mergeProposals,
      search_budget: { month, brave_units: Number(brave?.units ?? 0) },
      auto_send: autoSend?.value ?? null,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
