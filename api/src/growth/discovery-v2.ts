import { qualityGate, type GatedCandidate } from './quality-gate.js';
import { assessLead, type LeadAssessment } from './lead-intelligence.js';
import { assessPresence, type FacebookFinding, type NoWebsiteEvidence, type PresenceClass, type WebsiteFinding } from './presence.js';
import { mergeSourceRecords, type MergeConflict, type MergedBusiness } from './sources/merge.js';
import type { SourceRegistry } from './sources/registry.js';
import type { SourceId, SourceRecord } from './sources/types.js';
import type { EvidenceCategory, RejectReason, ScoringCompany } from './evidence-scorer.js';
import type { WebsiteSignals } from './website-signals.js';

/**
 * Growth v2 – kontrolowany Discovery v2 (job z twardymi limitami, warunkami STOP i bezpiecznym wznowieniem).
 *
 *   DISCOVER → IDENTIFY → VERIFY → DEDUPLICATE → CLASSIFY → (LINKARO → TIDYROW → AUDIT) → LEAD INTELLIGENCE → PRICING → HUMAN APPROVAL
 *
 * Job NIGDY nie przechodzi do OUTREACH: ostatni etap to kolejka do akceptacji człowieka. Nie zapisuje nic sam –
 * zapis wykonuje wstrzyknięty `persist` (w dry-run brak). Wywołania płatne tylko w budżecie `braveBudget`.
 * Uruchomienie na produkcji wymaga osobnej zgody (runner discovery i codzienne CH w n8n pozostają wyłączone).
 */

export const DISCOVERY_V2_LIMITS = { maxCandidates: 500, maxPages: 20, braveBudget: 50, pageSize: 100 } as const;

export interface DiscoveryJobSpec {
  segment: { label: string; sicCodes: string[] };
  location: { postcode?: string; city?: string };
  maxCandidates: number;
  maxPages: number;
  /** Maksimum płatnych zapytań Brave w całym jobie (0 = bez Brave). */
  braveBudget: number;
  stop?: { maxErrors?: number; maxConsecutiveEmptyPages?: number; maxDurationMs?: number };
  dryRun: boolean;
}

export function validateJobSpec(spec: DiscoveryJobSpec): string[] {
  const errors: string[] = [];
  if (!spec.segment.label.trim()) errors.push('segment.label wymagany');
  if (spec.segment.sicCodes.length === 0 || spec.segment.sicCodes.some((code) => !/^\d{4,5}$/.test(code))) errors.push('segment.sicCodes: kody SIC 4–5 cyfr');
  if (!spec.location.postcode && !spec.location.city) errors.push('location: postcode albo city');
  if (!Number.isInteger(spec.maxCandidates) || spec.maxCandidates < 1 || spec.maxCandidates > DISCOVERY_V2_LIMITS.maxCandidates) errors.push(`maxCandidates 1–${DISCOVERY_V2_LIMITS.maxCandidates}`);
  if (!Number.isInteger(spec.maxPages) || spec.maxPages < 1 || spec.maxPages > DISCOVERY_V2_LIMITS.maxPages) errors.push(`maxPages 1–${DISCOVERY_V2_LIMITS.maxPages}`);
  if (!Number.isInteger(spec.braveBudget) || spec.braveBudget < 0 || spec.braveBudget > DISCOVERY_V2_LIMITS.braveBudget) errors.push(`braveBudget 0–${DISCOVERY_V2_LIMITS.braveBudget}`);
  return errors;
}

export type StopReason = 'completed' | 'max_candidates' | 'max_pages' | 'brave_budget' | 'max_errors' | 'empty_pages' | 'max_duration' | 'source_unavailable';

/** Punkt kontrolny: wznowienie zaczyna od następnej strony; już przetworzone klucze nie są powtarzane. */
export interface DiscoveryCheckpoint {
  nextPage: number;
  processedKeys: string[];
  candidates: number;
  braveUsed: number;
  errors: number;
}

export interface QueuedLead {
  business: MergedBusiness;
  lead: LeadAssessment;
  findings: { website: WebsiteFinding; facebook: FacebookFinding; verification?: Pick<WebsiteVerification, 'url' | 'category' | 'score' | 'hardEvidence' | 'rejectReason'> | null };
  stage: 'HUMAN_APPROVAL';
}

/**
 * Podsumowanie WSZYSTKICH firm przetworzonych w tym wykonaniu (nie tylko zakwalifikowanych) – do raportu dry-run.
 * website: CONFIRMED = strona z zaufanego źródła; REVIEW = niepotwierdzony kandydat; NONE = żadne źródło nie podało strony.
 * needsExternalSearch: brak strony i nieznana obecność → rozstrzygnie dopiero wyszukiwanie (Brave) albo Meta.
 */
export interface DiscoverySummary {
  processed: number;
  inactive: number;
  inLinkaro: number;
  presence: Record<PresenceClass | 'unknown', number>;
  website: Record<'CONFIRMED' | 'REVIEW' | 'NONE', number>;
  websiteFinding: Record<WebsiteFinding, number>;
  facebookFinding: Record<FacebookFinding, number>;
  needsExternalSearch: number;
  /** Najlepsza ocena weryfikacji strony (none = brak adresu do sprawdzenia). */
  verification: Record<EvidenceCategory | 'none', number>;
  /** Powody REJECT z evidence-scorer (rzeczywisty warunek decyzji). */
  rejectReasons: Record<string, number>;
  potentialWebsiteLeads: number;
  reasons: Record<string, number>;
  services: Record<string, number>;
  packages: Record<string, number>;
}

export function emptySummary(): DiscoverySummary {
  return {
    processed: 0, inactive: 0, inLinkaro: 0,
    presence: { website_facebook: 0, website_only: 0, facebook_only: 0, none: 0, unknown: 0 },
    website: { CONFIRMED: 0, REVIEW: 0, NONE: 0 },
    websiteFinding: { WEBSITE_FOUND: 0, WEBSITE_NOT_FOUND: 0, NO_WEBSITE_CONFIRMED: 0, WEBSITE_NOT_CHECKED: 0 },
    facebookFinding: { FACEBOOK_FOUND: 0, FACEBOOK_NOT_FOUND: 0, FACEBOOK_NOT_CHECKED: 0 },
    needsExternalSearch: 0, verification: { CONFIRMED: 0, PROBABLE: 0, REVIEW: 0, REJECT: 0, none: 0 }, rejectReasons: {}, potentialWebsiteLeads: 0, reasons: {}, services: {}, packages: {},
  };
}

function addToSummary(summary: DiscoverySummary, business: MergedBusiness, lead: LeadAssessment, active: boolean, findings: QueuedLead['findings']): void {
  const bump = (map: Record<string, number>, key: string) => { map[key] = (map[key] ?? 0) + 1; };
  summary.processed += 1;
  if (!active) summary.inactive += 1;
  if (business.sources.includes('linkaro')) summary.inLinkaro += 1;
  summary.presence[business.presence ?? 'unknown'] += 1;
  const website = business.website ? 'CONFIRMED' : business.records.some((record) => record.website) ? 'REVIEW' : 'NONE';
  summary.website[website] += 1;
  summary.websiteFinding[findings.website] += 1;
  summary.facebookFinding[findings.facebook] += 1;
  summary.verification[findings.verification?.category ?? 'none'] += 1;
  if (findings.verification?.category === 'REJECT') {
    const reason = findings.verification.rejectReason ?? 'unknown';
    summary.rejectReasons[reason] = (summary.rejectReasons[reason] ?? 0) + 1;
  }
  // Do wyszukiwania zewnętrznego: żadne źródło jeszcze nie szukało strony.
  if (findings.website === 'WEBSITE_NOT_CHECKED') summary.needsExternalSearch += 1;
  if (business.potential_tidyrow_website_lead) summary.potentialWebsiteLeads += 1;
  if (lead.qualified) {
    for (const reason of lead.lead_reasons) bump(summary.reasons, reason);
    bump(summary.services, lead.recommended_service);
    bump(summary.packages, lead.recommended_package);
  }
}

const GATE_STAGE = { NEEDS_ENRICHMENT: 'needs_enrichment', NO_ACTIONABLE_CONTACT: 'rejected_no_contact', HUMAN_REVIEW: 'human_review' } as const;

export interface DiscoveryJobResult {
  stop: StopReason;
  checkpoint: DiscoveryCheckpoint;
  queued: QueuedLead[];
  conflicts: MergeConflict[];
  attempts: { page: number; source: SourceId; outcome: string; reason?: string; records: number; costUnits: number }[];
  stages: Record<'discovered' | 'identified' | 'enriched' | 'classified' | 'qualified' | 'awaiting_human_approval' | 'needs_enrichment' | 'rejected_no_contact' | 'human_review', number>;
  /** Podsumowanie tego wykonania (po wznowieniu liczone od punktu kontrolnego). */
  summary: DiscoverySummary;
}

/** Wynik weryfikacji kandydata strony przez evidence-scorer (nazwa, numer CH, kod pocztowy/adres, domena, telefon). */
export interface WebsiteVerification {
  url: string;
  category: EvidenceCategory;
  score: number;
  hardEvidence: string[];
  /** Sygnały jakości z pobranej strony głównej (tylko CONFIRMED/PROBABLE). */
  signals: WebsiteSignals | null;
  /** Powód REJECT (tylko gdy category = REJECT). */
  rejectReason?: RejectReason | null;
}

export interface DiscoveryDeps {
  /**
   * Weryfikacja adresów stron (z Brave, LINKARO itd.): pobranie strony i ocena dowodów. Gdy podana, adres bez
   * weryfikacji NIGDY nie jest traktowany jako strona firmy; REJECT = adres nie należy do firmy.
   */
  verifyWebsite?: (input: { company: ScoringCompany; urls: string[] }) => Promise<WebsiteVerification | null>;
  /** Rejestr z darmowym źródłem listy firm (CH advanced search) i opcjonalnymi źródłami wzbogacenia. */
  registry: SourceRegistry;
  /** Źródła wzbogacenia jednej firmy (np. linkaro, osm, brave, meta) – w podanej kolejności. */
  enrichSources: readonly SourceId[];
  /** Sygnały strony (pobranie strony głównej przez istniejący fetcher z robots.txt); brak → ocena tylko z obecności. */
  websiteSignals?: (business: MergedBusiness) => Promise<WebsiteSignals | null>;
  /** Zapis wyników (kandydaci / kolejka przeglądu). Pomijany w dry-run. */
  persist?: (leads: QueuedLead[], checkpoint: DiscoveryCheckpoint, gated: GatedCandidate[]) => Promise<void>;
  saveCheckpoint?: (checkpoint: DiscoveryCheckpoint) => Promise<void>;
  now?: () => Date;
  clock?: () => number;
}

export async function runDiscoveryJob(spec: DiscoveryJobSpec, deps: DiscoveryDeps, resume?: DiscoveryCheckpoint): Promise<DiscoveryJobResult> {
  const invalid = validateJobSpec(spec);
  if (invalid.length) throw new Error(`niepoprawny job: ${invalid.join('; ')}`);
  const now = deps.now ?? (() => new Date());
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const maxErrors = spec.stop?.maxErrors ?? 5;
  const maxEmpty = spec.stop?.maxConsecutiveEmptyPages ?? 2;
  const maxDuration = spec.stop?.maxDurationMs ?? 30 * 60_000;

  const checkpoint: DiscoveryCheckpoint = resume
    ? { ...resume, processedKeys: [...resume.processedKeys] }
    : { nextPage: 0, processedKeys: [], candidates: 0, braveUsed: 0, errors: 0 };
  const seen = new Set(checkpoint.processedKeys);
  const result: DiscoveryJobResult = {
    stop: 'completed', checkpoint, queued: [], conflicts: [], attempts: [],
    stages: { discovered: 0, identified: 0, enriched: 0, classified: 0, qualified: 0, awaiting_human_approval: 0, needs_enrichment: 0, rejected_no_contact: 0, human_review: 0 },
    summary: emptySummary(),
  };
  let emptyPages = 0;

  const stopWith = (reason: StopReason) => { result.stop = reason; return result; };

  while (true) {
    if (checkpoint.nextPage >= spec.maxPages) return finish(stopWith('max_pages'));
    if (checkpoint.candidates >= spec.maxCandidates) return finish(stopWith('max_candidates'));
    if (checkpoint.errors >= maxErrors) return finish(stopWith('max_errors'));
    if (clock() - started > maxDuration) return finish(stopWith('max_duration'));

    // DISCOVER: jedna strona listy firm z rejestru (darmowe, oficjalne).
    const page = checkpoint.nextPage;
    const listing = await deps.registry.run(
      { categories: spec.segment.sicCodes, postcode: spec.location.postcode, city: spec.location.city, page, limit: DISCOVERY_V2_LIMITS.pageSize },
      { only: ['companies_house'] },
      now(),
    );
    for (const attempt of listing.attempts) result.attempts.push({ page, ...attempt });
    const listAttempt = listing.attempts[0];
    if (!listAttempt || listAttempt.outcome === 'skipped') return finish(stopWith('source_unavailable'));
    if (listAttempt.outcome === 'error') checkpoint.errors += 1;
    checkpoint.nextPage += 1;

    const fresh = listing.records.filter((record) => !seen.has(`${record.source}:${record.external_id}`));
    result.stages.discovered += fresh.length;
    if (listing.records.length === 0) {
      emptyPages += 1;
      if (emptyPages >= maxEmpty) return finish(stopWith('empty_pages'));
      continue;
    }
    emptyPages = 0;

    const pageLeads: QueuedLead[] = [];
    const pageGated: GatedCandidate[] = [];
    for (const company of fresh) {
      if (checkpoint.candidates >= spec.maxCandidates) break;
      const key = `${company.source}:${company.external_id}`;

      // IDENTIFY + VERIFY: wzbogacenie z kolejnych źródeł; Brave tylko w budżecie joba.
      const braveLeft = spec.braveBudget - checkpoint.braveUsed;
      const enrichment = await deps.registry.run(
        { name: company.legal_name ?? company.trading_name ?? '', companyNumber: company.external_id, postcode: company.postcode ?? undefined, city: company.city ?? undefined },
        { only: deps.enrichSources.filter((id) => id !== 'companies_house'), allowPaid: braveLeft > 0, maxCostUnits: Math.max(0, braveLeft) },
        now(),
      );
      for (const attempt of enrichment.attempts) result.attempts.push({ page, ...attempt });
      checkpoint.braveUsed += enrichment.attempts.filter((attempt) => attempt.source === 'brave').reduce((sum, attempt) => sum + attempt.costUnits, 0);
      checkpoint.errors += enrichment.attempts.filter((attempt) => attempt.outcome === 'error').length;
      result.stages.identified += 1;
      if (enrichment.records.length) result.stages.enriched += 1;

      // DEDUPLICATE + CLASSIFY: łączenie po CH / domenie / Facebooku; konflikty do człowieka.
      // Rekordy wzbogacenia zapytane numerem tej firmy są z nią wiązane (adaptery dopasowują nazwę + miejsce);
      // rekord z innym numerem CH nadal da konflikt zamiast połączenia.
      const ch = company.source === 'companies_house' ? company.external_id : null;
      const bound = enrichment.records.map((record) =>
        ch && !record.evidence.some((item) => /\bCH\s+[A-Z]{0,2}\d{4,8}\b/i.test(item)) ? { ...record, evidence: [...record.evidence, `zapytanie dla CH ${ch}`] } : record,
      );
      const merged = mergeSourceRecords([company, ...bound] satisfies SourceRecord[]);
      result.conflicts.push(...merged.conflicts);
      let business = merged.businesses.find((item) => item.records.includes(company)) ?? merged.businesses[0]!;
      // Strona i Facebook osobno, klasa obecności z połączenia (B3): „Brave nic nie znalazł” = WEBSITE_NOT_FOUND, nie brak strony.
      const okAttempt = (source: SourceId) => enrichment.attempts.some((attempt) => attempt.source === source && attempt.outcome === 'ok');
      const fromSource = (source: SourceId) => business.records.filter((record) => record.source === source);
      // VERIFY: każdy adres strony przechodzi przez evidence-scorer (CONFIRMED / PROBABLE / REVIEW / REJECT).
      // Sam URL z wyszukiwarki nie jest stroną firmy; REJECT wszystkich adresów = jak „nic nie znaleziono”.
      const urls = [...new Set([business.website, ...business.records.map((record) => record.website)].filter((url): url is string => Boolean(url)))];
      const verification = deps.verifyWebsite && urls.length
        ? await deps.verifyWebsite({
          company: { name: company.legal_name ?? company.trading_name ?? '', companyNumber: ch, postcode: company.postcode, city: company.city, addressLine: company.address, phone: business.phone },
          urls,
        })
        : null;
      const verified = deps.verifyWebsite ? verification?.category ?? null : undefined;
      if (verified !== undefined) {
        business = { ...business, website: verified === 'CONFIRMED' || verified === 'PROBABLE' ? verification!.url : null };
      }
      const allRejected = verified !== undefined && urls.length > 0 && (verified === null || verified === 'REJECT');
      const noWebsite = new Set<NoWebsiteEvidence>();
      if (okAttempt('brave') && (allRejected || !fromSource('brave').some((record) => record.website))) noWebsite.add('web_search');
      if (business.records.some((record) => record.source === 'linkaro' && record.evidence.includes('website_status=not_found'))) noWebsite.add('web_search');
      if (okAttempt('google_places') && !fromSource('google_places').some((record) => record.website)) noWebsite.add('places');
      const metaPages = fromSource('meta').filter((record) => record.facebook);
      if (metaPages.length > 0 && !metaPages.some((record) => record.website)) noWebsite.add('facebook_page');
      const assessed = assessPresence({
        websiteConfirmed: verified === undefined ? Boolean(business.website) : verified === 'CONFIRMED',
        websiteCandidate: verified === undefined ? business.records.some((record) => record.website) : verified === 'PROBABLE' || verified === 'REVIEW',
        noWebsite,
        facebookFound: Boolean(business.facebook),
        facebookChecked: okAttempt('meta') || okAttempt('google_places'),
      });
      business = { ...business, presence: assessed.presence, potential_tidyrow_website_lead: assessed.potential_tidyrow_website_lead };
      const findings: QueuedLead['findings'] = {
        website: assessed.website,
        facebook: assessed.facebook,
        verification: verification ? { url: verification.url, category: verification.category, score: verification.score, hardEvidence: verification.hardEvidence, rejectReason: verification.rejectReason ?? null } : null,
      };
      result.stages.classified += 1;

      // LEAD INTELLIGENCE + PRICING (wstępna) → HUMAN APPROVAL. Firma nieaktywna w CH nie jest leadem.
      // Sygnały jakości tylko ze strony CONFIRMED/PROBABLE (zweryfikowanej); bez weryfikacji – dotychczasowa ścieżka.
      const signals = verified !== undefined
        ? (verified === 'CONFIRMED' || verified === 'PROBABLE' ? verification!.signals : null)
        : business.website && deps.websiteSignals ? await deps.websiteSignals(business) : null;
      const active = !company.evidence.some((item) => /^CH: (dissolved|liquidation|closed|converted-closed)/i.test(item));
      const lead = assessLead({ presence: business.presence, website: signals, websiteFinding: findings.website, sicCodes: spec.segment.sicCodes, active });
      addToSummary(result.summary, business, lead, active, findings);
      // BRAMKA JAKOŚCI: ocena mówi o potrzebie, nie o tym, czy da się do firmy dotrzeć. Bez kanału kontaktu nie ma leada.
      if (lead.qualified) {
        const outcome = qualityGate({
          email: business.email, phone: business.phone, facebook: business.facebook, instagram: business.instagram,
          website: business.website ?? (allRejected ? null : urls[0] ?? null),
          contactForm: Boolean(signals?.leadCapture || signals?.contactLink), identityConflict: merged.conflicts.length > 0,
        });
        if (outcome === 'ACCEPT') {
          result.stages.qualified += 1;
          pageLeads.push({ business, lead, findings, stage: 'HUMAN_APPROVAL' });
        } else {
          result.stages[GATE_STAGE[outcome]] += 1;
          pageGated.push({ identity_key: business.key, ch_number: business.ch_number, outcome, sources: business.sources });
        }
      }
      seen.add(key);
      checkpoint.processedKeys.push(key);
      checkpoint.candidates += 1;
      if (checkpoint.errors >= maxErrors) break;
    }

    result.queued.push(...pageLeads);
    result.stages.awaiting_human_approval = result.queued.length;
    if (!spec.dryRun && deps.persist) await deps.persist(pageLeads, checkpoint, pageGated);
    if (deps.saveCheckpoint) await deps.saveCheckpoint(checkpoint);
    // Niepełna strona = koniec wyników w źródle.
    if (listing.records.length < DISCOVERY_V2_LIMITS.pageSize && listAttempt.outcome === 'ok') return finish(stopWith('completed'));
    if (spec.braveBudget > 0 && checkpoint.braveUsed >= spec.braveBudget && deps.enrichSources.includes('brave')) {
      // Budżet wyczerpany: dalsza praca bez Brave dałaby niepełną ocenę – zatrzymanie z możliwością wznowienia po zgodzie.
      return finish(stopWith('brave_budget'));
    }
  }

  function finish(res: DiscoveryJobResult): DiscoveryJobResult {
    res.stages.awaiting_human_approval = res.queued.length;
    return res;
  }
}
