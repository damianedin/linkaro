import { normalizeChNumber } from './company-number.js';
import { hostOf } from './site-resolver.js';
import { isBlockedSiteHost } from '../enrichment/website-match.js';
import { FREE_EMAIL_DOMAINS } from '../normalize.js';

/** Dodatkowe domeny skrzynek prywatnych (companies.domain bywa domeną e-maila, nie strony). */
const EXTRA_MAILBOX_DOMAINS = new Set(['msn.com', 'me.com', 'mac.com', 'ymail.com', 'virginmedia.com', 'blueyonder.co.uk', 'live.co.uk', 'outlook.co.uk', 'mail.com', 'gmx.com', 'gmx.co.uk', 'proton.me', 'tiscali.co.uk', 'ntlworld.com']);
/** Domena wspólna dla większej liczby tożsamości to dostawca/portal, nie firma – nie tworzy propozycji. */
export const MAX_IDENTITIES_PER_DOMAIN = 3;

/**
 * Growth v2: rejestr tożsamości firm (migracja 020) – projekt i dry-run, bez automatycznych scaleń.
 *
 * Jedna firma może mieć wiele kluczy: companies.id, discovery_candidates.id, numer CH, domena, firm_id w Tidyrow,
 * w przyszłości Facebook Page ID. Klucze MOCNE (numer CH, powiązanie kandydat→firma, identyczne id) łączą rekordy
 * w jedną tożsamość automatycznie (w pamięci / w rejestrze). Klucz SŁABY (sama domena) tworzy tylko propozycję
 * scalenia do decyzji człowieka. Dwie różne firmy w companies w jednej tożsamości = propozycja, nigdy scalenie.
 */

export type IdentityKeyType = 'ch_number' | 'domain' | 'linkaro_company_id' | 'discovery_candidate_id' | 'tidyrow_firm_id' | 'facebook_page_id';

export interface CompanyRecord { id: string; name: string; company_number: string | null; domain: string | null }
export interface CandidateRecord { id: string; name: string; company_number: string | null; promoted_company_id: string | null; status: string }
export interface TidyrowFirmRecord { firm_id: string; company_name: string; website: string | null; origin: string }

export interface IdentityKey { type: IdentityKeyType; value: string }

export interface Identity {
  id: number;
  keys: IdentityKey[];
  companyIds: string[];
  candidateIds: string[];
  tidyrowFirmIds: string[];
  displayName: string;
}

export type TidyrowResolution =
  | { firmId: string; kind: 'same_company_id'; companyId: string }
  | { firmId: string; kind: 'candidate_promoted'; candidateId: string; companyId: string }
  /** Kandydat NIE był promowany, ale ta sama firma (numer CH) istnieje już w companies – np. dodana ręcznie. */
  | { firmId: string; kind: 'candidate_matches_company'; candidateId: string; companyId: string }
  | { firmId: string; kind: 'candidate_not_promoted'; candidateId: string; companyId: null }
  | { firmId: string; kind: 'linked_by_ch_number'; companyId: string }
  | { firmId: string; kind: 'unlinked'; companyId: null };

export interface MergeProposal { reason: 'multiple_companies' | 'domain_only'; identityIds: number[]; companyIds: string[]; detail: string }

export interface IdentityReport {
  identities: Identity[];
  tidyrow: TidyrowResolution[];
  proposals: MergeProposal[];
  /** Firmy Tidyrow, które po synchronizacji z LINKARO dałyby duplikat (inny firm_id dla tej samej tożsamości). */
  duplicateRisks: Array<{ firmId: string; companyId: string; detail: string }>;
  /** Domeny wspólne dla wielu tożsamości (dostawcy poczty/hostingu) – pominięte. */
  ignoredSharedDomains: Array<{ domain: string; identities: number }>;
  /** Domeny należące do DOKŁADNIE jednej tożsamości – bezpieczne jako klucz `domain` w rejestrze. */
  uniqueDomains: Array<{ identityId: number; domain: string }>;
}

const keyOf = (key: IdentityKey) => `${key.type}:${key.value}`;

function domainKey(raw: string | null): string | null {
  if (!raw) return null;
  const host = hostOf(raw);
  if (!host || isBlockedSiteHost(host) || FREE_EMAIL_DOMAINS.has(host) || EXTRA_MAILBOX_DOMAINS.has(host)) return null;
  return host;
}

class UnionFind {
  private readonly parent = new Map<string, string>();
  find(x: string): string {
    if (!this.parent.has(x)) this.parent.set(x, x);
    const p = this.parent.get(x)!;
    if (p === x) return x;
    const root = this.find(p);
    this.parent.set(x, root);
    return root;
  }
  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(rb, ra);
  }
  nodes(): string[] {
    return [...this.parent.keys()];
  }
}

export function buildIdentityReport(input: { companies: CompanyRecord[]; candidates: CandidateRecord[]; tidyrowFirms: TidyrowFirmRecord[] }): IdentityReport {
  const uf = new UnionFind();
  const names = new Map<string, string>();
  const strong = (a: IdentityKey, b: IdentityKey) => uf.union(keyOf(a), keyOf(b));
  const companyIds = new Set(input.companies.map((company) => company.id));
  const candidatesById = new Map(input.candidates.map((candidate) => [candidate.id, candidate]));
  const domainOwners = new Map<string, Set<string>>();

  const ch = (raw: string | null): IdentityKey | null => {
    const number = normalizeChNumber(raw);
    return number ? { type: 'ch_number', value: number.canonical } : null;
  };

  for (const company of input.companies) {
    const own: IdentityKey = { type: 'linkaro_company_id', value: company.id };
    uf.find(keyOf(own));
    names.set(keyOf(own), company.name);
    const number = ch(company.company_number);
    if (number) strong(own, number);
    const domain = domainKey(company.domain);
    if (domain) {
      const owners = domainOwners.get(domain) ?? new Set<string>();
      owners.add(keyOf(own));
      domainOwners.set(domain, owners);
    }
  }
  for (const candidate of input.candidates) {
    const own: IdentityKey = { type: 'discovery_candidate_id', value: candidate.id };
    uf.find(keyOf(own));
    names.set(keyOf(own), candidate.name);
    const number = ch(candidate.company_number);
    if (number) strong(own, number);
    if (candidate.promoted_company_id) strong(own, { type: 'linkaro_company_id', value: candidate.promoted_company_id });
  }
  for (const firm of input.tidyrowFirms) {
    const own: IdentityKey = { type: 'tidyrow_firm_id', value: firm.firm_id };
    uf.find(keyOf(own));
    names.set(keyOf(own), firm.company_name);
    if (companyIds.has(firm.firm_id)) strong(own, { type: 'linkaro_company_id', value: firm.firm_id });
    else if (candidatesById.has(firm.firm_id)) strong(own, { type: 'discovery_candidate_id', value: firm.firm_id });
    const domain = domainKey(firm.website);
    if (domain) {
      const owners = domainOwners.get(domain) ?? new Set<string>();
      owners.add(keyOf(own));
      domainOwners.set(domain, owners);
    }
  }

  // Grupowanie po korzeniu.
  const groups = new Map<string, string[]>();
  for (const node of uf.nodes()) {
    const root = uf.find(node);
    groups.set(root, [...(groups.get(root) ?? []), node]);
  }
  const identities: Identity[] = [];
  const identityOf = new Map<string, number>();
  for (const members of groups.values()) {
    const keys = members.map((member) => {
      const [type, ...rest] = member.split(':');
      return { type: type as IdentityKeyType, value: rest.join(':') };
    });
    const id = identities.length + 1;
    for (const member of members) identityOf.set(member, id);
    const valuesOf = (type: IdentityKeyType) => keys.filter((key) => key.type === type).map((key) => key.value).sort();
    identities.push({
      id,
      keys,
      companyIds: valuesOf('linkaro_company_id').filter((value) => companyIds.has(value)),
      candidateIds: valuesOf('discovery_candidate_id'),
      tidyrowFirmIds: valuesOf('tidyrow_firm_id'),
      displayName: members.map((member) => names.get(member)).find((name) => name) ?? '',
    });
  }

  const proposals: MergeProposal[] = [];
  const ignoredSharedDomains: IdentityReport['ignoredSharedDomains'] = [];
  const uniqueDomains: IdentityReport['uniqueDomains'] = [];
  for (const identity of identities) {
    if (identity.companyIds.length > 1) {
      proposals.push({ reason: 'multiple_companies', identityIds: [identity.id], companyIds: identity.companyIds, detail: `${identity.displayName}: ${identity.companyIds.length} rekordy w companies` });
    }
  }
  for (const [domain, owners] of domainOwners) {
    const ids = [...new Set([...owners].map((owner) => identityOf.get(owner)!))].sort((a, b) => a - b);
    if (ids.length === 1) {
      uniqueDomains.push({ identityId: ids[0]!, domain });
    } else if (ids.length > MAX_IDENTITIES_PER_DOMAIN) {
      ignoredSharedDomains.push({ domain, identities: ids.length });
    } else if (ids.length > 1) {
      proposals.push({
        reason: 'domain_only',
        identityIds: ids,
        companyIds: ids.flatMap((id) => identities[id - 1]!.companyIds),
        detail: `wspólna domena ${domain}`,
      });
    }
  }

  const tidyrow: TidyrowResolution[] = [];
  const duplicateRisks: IdentityReport['duplicateRisks'] = [];
  for (const firm of input.tidyrowFirms) {
    const identity = identities[identityOf.get(`tidyrow_firm_id:${firm.firm_id}`)! - 1]!;
    const company = identity.companyIds.length === 1 ? identity.companyIds[0]! : null;
    let resolution: TidyrowResolution;
    if (companyIds.has(firm.firm_id)) resolution = { firmId: firm.firm_id, kind: 'same_company_id', companyId: firm.firm_id };
    else if (candidatesById.has(firm.firm_id)) {
      const candidate = candidatesById.get(firm.firm_id)!;
      if (candidate.promoted_company_id) resolution = { firmId: firm.firm_id, kind: 'candidate_promoted', candidateId: candidate.id, companyId: candidate.promoted_company_id };
      else if (company) resolution = { firmId: firm.firm_id, kind: 'candidate_matches_company', candidateId: candidate.id, companyId: company };
      else resolution = { firmId: firm.firm_id, kind: 'candidate_not_promoted', candidateId: candidate.id, companyId: null };
    } else if (company) resolution = { firmId: firm.firm_id, kind: 'linked_by_ch_number', companyId: company };
    else resolution = { firmId: firm.firm_id, kind: 'unlinked', companyId: null };
    tidyrow.push(resolution);
    if (resolution.companyId && resolution.companyId !== firm.firm_id) {
      duplicateRisks.push({ firmId: firm.firm_id, companyId: resolution.companyId, detail: `${firm.company_name}: Tidyrow firm_id ≠ companies.id – synchronizacja utworzyłaby drugą firmę` });
    }
  }

  return { identities, tidyrow, proposals, duplicateRisks, ignoredSharedDomains, uniqueDomains };
}
