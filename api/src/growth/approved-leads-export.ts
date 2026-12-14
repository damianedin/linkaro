import { createHash } from 'node:crypto';
import type pg from 'pg';

/**
 * HUMAN_APPROVAL → Tidyrow: zaakceptowane leady jako plik `local-import` Tidyrow (wersja 1). TYLKO ODCZYT LINKARO.
 *
 *   approved lead → deduplikacja (numer CH, domena) z firmami LINKARO → firm_id → plik importu → (Tidyrow) kolejka audytu → audyt → wycena.
 *
 * - Lead ze zweryfikowaną stroną (CONFIRMED → HIGH, PROBABLE → MEDIUM) trafia do audytu.
 * - Firma już w LINKARO ze stroną confirmed/probable jest pomijana: Tidyrow dostaje ją zwykłą synchronizacją.
 * - Firma już w LINKARO bez takiej strony: eksport z jej id (Tidyrow przejmie wpis, gdy LINKARO zacznie go dostarczać).
 * - Nowa firma: firm_id deterministyczny z identity_key (ponowny eksport = te same id, import w Tidyrow jest idempotentny).
 * - Lead bez strony (WEBSITE_NOT_FOUND / NO_WEBSITE): bez audytu – lista „budowa strony” z wyceną wstępną Lead Intelligence.
 * Nic nie jest wysyłane; kontakt z firmą pozostaje osobnym, ręcznym krokiem.
 */

export interface ApprovedLeadRow {
  id: string;
  identity_key: string;
  company_id: string | null;
  display_name: string;
  ch_number: string | null;
  website: string | null;
  presence_class: string | null;
  tidyrow_lead_score: number;
  lead_reasons: string[];
  recommended_service: string;
  recommended_package: string;
  estimated_price_from: number;
  decided_by: string | null;
  decided_at: Date | string | null;
  sources?: string[];
  potential_tidyrow_website_lead?: boolean;
  basis?: string;
}

/** Lead Intelligence + pochodzenie – do pakietu przeglądu (READY_FOR_HUMAN_REVIEW) w Tidyrow. */
export interface ExportedLead {
  lead_id: string;
  name: string;
  ch_number: string | null;
  website: string | null;
  website_status: 'CONFIRMED' | 'PROBABLE' | 'NOT_FOUND';
  presence: string;
  score: number;
  reasons: string[];
  service: string;
  package: string;
  price_from: number;
  basis: string | null;
  sources: string[];
  approved_by: string | null;
  approved_at: string;
}

export interface LinkaroMatchRow {
  id: string;
  name: string;
  company_number: string | null;
  domain: string | null;
  website: string | null;
  website_status: string;
  postcode: string | null;
  city: string | null;
}

export interface TidyrowLocalFirm {
  firm_id: string;
  company_name: string;
  website: string;
  city: string | null;
  postcode: string | null;
  level: 'HIGH' | 'MEDIUM';
  evidence: string[];
  verified_at: string;
  origin_source: string;
}

export type ExportSkipReason = 'in_linkaro_sync' | 'duplicate_domain' | 'ambiguous_match';

export interface ApprovedLeadsExport {
  file: { version: 1; firms: TidyrowLocalFirm[] } | null;
  audit: Array<{ lead_id: string; firm_id: string; name: string; website: string; level: 'HIGH' | 'MEDIUM'; matched: 'linkaro_company' | 'new'; lead: ExportedLead }>;
  websiteBuild: Array<{ lead_id: string; name: string; ch_number: string | null; reasons: string[]; service: string; package: string; price_from: number; lead: ExportedLead }>;
  skipped: Array<{ lead_id: string; name: string; reason: ExportSkipReason; detail: string; firm_id?: string; lead: ExportedLead }>;
}

/** UUID v5-podobny (SHA-1, wersja 5, wariant RFC 4122) – stabilny dla tej samej tożsamości. */
export function stableFirmId(identityKey: string): string {
  const bytes = createHash('sha1').update(`linkaro-growth-v2:${identityKey}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function domainOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url.includes('://') ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function exportedLead(lead: ApprovedLeadRow): ExportedLead {
  const confirmed = lead.presence_class === 'website_only' || lead.presence_class === 'website_facebook';
  return {
    lead_id: lead.id,
    name: lead.display_name,
    ch_number: lead.ch_number,
    website: lead.website,
    website_status: lead.website ? (confirmed ? 'CONFIRMED' : 'PROBABLE') : 'NOT_FOUND',
    presence: lead.presence_class ?? 'UNKNOWN',
    score: lead.tidyrow_lead_score,
    reasons: lead.lead_reasons,
    service: lead.recommended_service,
    package: lead.recommended_package,
    price_from: lead.estimated_price_from,
    basis: lead.basis ?? null,
    sources: lead.sources ?? [],
    approved_by: lead.decided_by,
    approved_at: iso(lead.decided_at),
  };
}

const normCh = (value: string | null) => (value ? value.replace(/\s+/g, '').toUpperCase() : null);
const iso = (value: Date | string | null) => (value instanceof Date ? value.toISOString() : value ?? new Date(0).toISOString());

export function buildApprovedLeadsExport(leads: readonly ApprovedLeadRow[], companies: readonly LinkaroMatchRow[]): ApprovedLeadsExport {
  const byCh = new Map<string, LinkaroMatchRow>();
  const byDomain = new Map<string, LinkaroMatchRow[]>();
  for (const company of companies) {
    const ch = normCh(company.company_number);
    if (ch) byCh.set(ch, company);
    const domain = company.domain?.toLowerCase().replace(/^www\./, '') ?? domainOf(company.website);
    if (domain) byDomain.set(domain, [...(byDomain.get(domain) ?? []), company]);
  }

  const out: ApprovedLeadsExport = { file: null, audit: [], websiteBuild: [], skipped: [] };
  const firms: TidyrowLocalFirm[] = [];
  const usedDomains = new Map<string, string>();

  for (const lead of leads) {
    if (!lead.website) {
      out.websiteBuild.push({
        lead_id: lead.id, name: lead.display_name, ch_number: lead.ch_number, reasons: lead.lead_reasons,
        service: lead.recommended_service, package: lead.recommended_package, price_from: lead.estimated_price_from, lead: exportedLead(lead),
      });
      continue;
    }
    const domain = domainOf(lead.website);
    const skip = (reason: ExportSkipReason, detail: string, firmId?: string) => out.skipped.push({ lead_id: lead.id, name: lead.display_name, reason, detail, firm_id: firmId, lead: exportedLead(lead) });
    if (!domain) { skip('ambiguous_match', 'niepoprawny adres strony'); continue; }

    // Deduplikacja: numer CH (unikalny w LINKARO) ma pierwszeństwo; domena tylko gdy wskazuje jedną firmę.
    const chMatch = lead.ch_number ? byCh.get(normCh(lead.ch_number)!) : undefined;
    const domainMatches = byDomain.get(domain) ?? [];
    const byId = lead.company_id ? companies.find((company) => company.id === lead.company_id) : undefined;
    let match = byId ?? chMatch;
    if (!match && domainMatches.length > 1) { skip('ambiguous_match', `domena ${domain} w ${domainMatches.length} firmach LINKARO`); continue; }
    if (!match && domainMatches.length === 1) {
      const candidate = domainMatches[0]!;
      const otherCh = normCh(candidate.company_number);
      if (otherCh && lead.ch_number && otherCh !== normCh(lead.ch_number)) { skip('ambiguous_match', `domena ${domain} należy do firmy CH ${otherCh}`); continue; }
      match = candidate;
    }
    if (match && (match.website_status === 'confirmed' || match.website_status === 'probable') && match.website) {
      skip('in_linkaro_sync', `firma ${match.id} ma stronę ${match.website_status} – Tidyrow dostaje ją synchronizacją`, match.id);
      continue;
    }
    const firmId = match?.id ?? stableFirmId(lead.identity_key);
    const owner = usedDomains.get(domain);
    if (owner && owner !== firmId) { skip('duplicate_domain', `domena ${domain} już w eksporcie (${owner})`); continue; }
    usedDomains.set(domain, firmId);

    const level: 'HIGH' | 'MEDIUM' = lead.presence_class === 'website_only' || lead.presence_class === 'website_facebook' ? 'HIGH' : 'MEDIUM';
    firms.push({
      firm_id: firmId,
      company_name: lead.display_name.slice(0, 300),
      website: lead.website.includes('://') ? lead.website : `https://${lead.website}`,
      city: match?.city ?? null,
      postcode: match?.postcode ?? null,
      level,
      evidence: [
        `growth_v2 lead ${lead.id}, wynik ${lead.tidyrow_lead_score}`,
        ...(lead.ch_number ? [`CH ${lead.ch_number}`] : []),
        `strona ${level === 'HIGH' ? 'CONFIRMED' : 'PROBABLE'} (evidence-scorer)`,
        `akceptacja: ${lead.decided_by ?? '?'}`,
        ...lead.lead_reasons.slice(0, 6).map((reason) => `powód: ${reason}`),
      ].map((item) => item.slice(0, 200)).slice(0, 10),
      verified_at: iso(lead.decided_at),
      origin_source: 'growth_v2',
    });
    out.audit.push({ lead_id: lead.id, firm_id: firmId, name: lead.display_name, website: firms.at(-1)!.website, level, matched: match ? 'linkaro_company' : 'new', lead: exportedLead(lead) });
  }
  out.file = firms.length ? { version: 1, firms } : null;
  return out;
}

/** Odczyt w transakcji READ ONLY: zaakceptowane leady + firmy LINKARO pasujące numerem CH lub domeną. */
export async function loadApprovedLeadsExport(pool: pg.Pool): Promise<ApprovedLeadsExport> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const leads = (await client.query<ApprovedLeadRow>(
      // Analiza nie wymaga kliknięcia: oprócz zatwierdzonych idą leady z kompletem dowodów (potwierdzona strona albo potwierdzony brak
      // strony + e-mail firmy). Ich status w LINKARO się nie zmienia; bramką człowieka jest dopiero wiadomość do klienta.
      `SELECT l.id::text, identity_key, company_id::text, display_name, ch_number, l.website, presence_class, tidyrow_lead_score, lead_reasons,
              recommended_service, recommended_package, estimated_price_from,
              coalesce(decided_by, 'AUTOMAT: kontrole dowodow') AS decided_by, coalesce(decided_at, assessed_at) AS decided_at,
              sources, potential_tidyrow_website_lead, basis
         FROM lead_assessments l
        WHERE human_approval_required AND (approval_status = 'approved' OR (approval_status = 'pending'
              AND (presence_class IN ('website_only', 'website_facebook') OR 'NO_WEBSITE' = ANY(lead_reasons))
              AND EXISTS (SELECT 1 FROM companies c WHERE c.id = l.company_id AND coalesce(c.email, '') <> '' AND c.verification_status = 'verified')))
        ORDER BY l.id`,
    )).rows;
    const chs = leads.map((lead) => normCh(lead.ch_number)).filter((value): value is string => value !== null);
    const domains = leads.map((lead) => domainOf(lead.website)).filter((value): value is string => value !== null);
    const ids = leads.map((lead) => lead.company_id).filter((value): value is string => value !== null);
    const companies = leads.length === 0 ? [] : (await client.query<LinkaroMatchRow>(
      `SELECT id::text, name, company_number, domain, website, website_status, postcode, city FROM companies
        WHERE upper(replace(coalesce(company_number, ''), ' ', '')) = ANY($1::text[])
           OR lower(regexp_replace(coalesce(domain, ''), '^www\\.', '')) = ANY($2::text[])
           OR id::text = ANY($3::text[])`,
      [chs, domains, ids],
    )).rows;
    await client.query('ROLLBACK');
    return buildApprovedLeadsExport(leads, companies);
  } finally {
    client.release();
  }
}
