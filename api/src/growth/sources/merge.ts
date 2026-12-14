import { normalizeChNumber } from '../company-number.js';
import { classifyPresence, isWebsiteLead, type PresenceClass } from '../presence.js';
import { hostOf } from '../site-resolver.js';
import type { SourceId, SourceRecord } from './types.js';

/**
 * Łączenie rekordów z różnych źródeł w jedną firmę (warstwa w pamięci, przed zapisem do Identity Registry).
 *
 * Klucze łączące (twarde): numer CH, domena strony WWW, adres strony Facebook, identyfikatory źródłowe
 * (linkaro/claim wskazują firmę LINKARO). Telefon i nazwa NIE łączą samodzielnie – są tylko wskazówką.
 * Gdy połączenie zjednoczyłoby dwa różne numery CH, nie jest wykonywane, a konflikt trafia do przeglądu człowieka.
 */

/** Domeny współdzielone – nie identyfikują jednej firmy. */
const SHARED_HOSTS = /(^|\.)(facebook\.com|fb\.com|instagram\.com|linktr\.ee|wixsite\.com|business\.site|google\.com|yell\.com|checkatrade\.com|bark\.com|gumtree\.com|blogspot\.com|wordpress\.com|square\.site|squarespace\.com)$/;

/** Rejestr źródeł: priorytet pól przy wyborze wartości (wyższy = ważniejszy przy tym samym zaufaniu). */
const SOURCE_PRIORITY: Record<SourceId, number> = {
  claim: 8, companies_house: 7, linkaro: 6, google_places: 5, meta: 4, osm: 3, self_registration: 2, brave: 1,
};

export interface MergedBusiness {
  key: string;
  ch_number: string | null;
  legal_name: string | null;
  trading_name: string | null;
  address: string | null;
  postcode: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  facebook: string | null;
  instagram: string | null;
  sources: SourceId[];
  records: SourceRecord[];
  confidence: number;
  presence: PresenceClass | null;
  /** FACEBOOK ONLY → potencjalny lead Tidyrow na nową stronę (kontakt nadal wymaga akceptacji człowieka). */
  potential_tidyrow_website_lead: boolean;
  cost_units: number;
}

export interface MergeConflict {
  reason: 'different_ch_numbers';
  key: string;
  ch_numbers: string[];
  records: { source: SourceId; external_id: string }[];
}

export interface MergeResult {
  businesses: MergedBusiness[];
  conflicts: MergeConflict[];
}

export function chNumberOf(record: SourceRecord): string | null {
  if (record.source === 'companies_house') return normalizeChNumber(record.external_id)?.canonical ?? null;
  for (const item of record.evidence) {
    const match = /\bCH\s+([A-Z]{0,2}\d{4,8})\b/i.exec(item);
    if (match) return normalizeChNumber(match[1])?.canonical ?? null;
  }
  return null;
}

export function websiteDomain(url: string | null): string | null {
  const host = url ? hostOf(url) : null;
  return host && !SHARED_HOSTS.test(host) ? host : null;
}

function facebookKey(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url.includes('://') ? url : `https://${url}`);
    const id = parsed.searchParams.get('id');
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    if (path === '' || path === '/profile.php') return id ? `fb:${id}` : null;
    return `fb:${path.split('/').filter(Boolean)[0]}`;
  } catch {
    return null;
  }
}

function keysOf(record: SourceRecord): string[] {
  const keys: string[] = [`src:${record.source}:${record.external_id}`];
  const ch = chNumberOf(record);
  if (ch) keys.push(`ch:${ch}`);
  const domain = websiteDomain(record.website);
  if (domain) keys.push(`domain:${domain}`);
  const fb = facebookKey(record.facebook);
  if (fb) keys.push(fb);
  if (record.source === 'meta') keys.push(`fb:${record.external_id}`);
  // Claim i LINKARO wskazują tę samą firmę LINKARO tylko przez wspólny company_id w dowodach.
  for (const item of record.evidence) {
    const match = /dla firmy ([0-9a-f-]{36})/.exec(item);
    if (match) keys.push(`src:linkaro:${match[1]}`);
  }
  return keys;
}

export function mergeSourceRecords(records: readonly SourceRecord[]): MergeResult {
  const parent = records.map((_, index) => index);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const chOfGroup = new Map<number, Set<string>>();
  records.forEach((record, index) => {
    const ch = chNumberOf(record);
    chOfGroup.set(index, new Set(ch ? [ch] : []));
  });
  const conflicts: MergeConflict[] = [];
  const owner = new Map<string, number>();

  records.forEach((record, index) => {
    for (const key of keysOf(record)) {
      const other = owner.get(key);
      if (other === undefined) { owner.set(key, index); continue; }
      const a = find(index);
      const b = find(other);
      if (a === b) continue;
      const union = new Set([...chOfGroup.get(a)!, ...chOfGroup.get(b)!]);
      if (union.size > 1) {
        conflicts.push({
          reason: 'different_ch_numbers',
          key,
          ch_numbers: [...union].sort(),
          records: [records[index]!, records[other]!].map((item) => ({ source: item.source, external_id: item.external_id })),
        });
        continue;
      }
      parent[a] = b;
      chOfGroup.set(b, union);
    }
  });

  const groups = new Map<number, SourceRecord[]>();
  records.forEach((record, index) => {
    const root = find(index);
    groups.set(root, [...(groups.get(root) ?? []), record]);
  });

  const businesses = [...groups.entries()].map(([root, group]) => buildBusiness(group, [...chOfGroup.get(root)!][0] ?? null));
  return { businesses, conflicts };
}

function pick<K extends keyof SourceRecord>(group: readonly SourceRecord[], field: K): SourceRecord[K] | null {
  const ranked = group
    .filter((record) => record[field] !== null && record[field] !== undefined)
    .sort((a, b) => b.confidence - a.confidence || SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source]);
  return ranked[0]?.[field] ?? null;
}

function buildBusiness(group: SourceRecord[], ch: string | null): MergedBusiness {
  // Strona WWW liczy się jako potwierdzona tylko z rekordu o zaufaniu ≥ 0.7 (sam wynik wyszukiwarki to za mało).
  const trustedWebsite = group.filter((record) => record.website && record.confidence >= 0.7 && websiteDomain(record.website));
  const website = pick(trustedWebsite, 'website');
  const facebook = pick(group, 'facebook');
  const metaChecked = group.some((record) => record.source === 'meta' || record.source === 'claim' || record.source === 'google_places');
  // Niepotwierdzony kandydat strony (np. z Brave) = REVIEW → klasa nieznana, dopóki człowiek/scorer nie rozstrzygnie.
  const presence = classifyPresence({
    website: website ? 'CONFIRMED' : group.some((record) => record.website) ? 'REVIEW' : null,
    facebook: facebook ? 'matched' : metaChecked ? 'not_found' : 'unchecked',
  });
  const sources = [...new Set(group.map((record) => record.source))].sort((a, b) => SOURCE_PRIORITY[b] - SOURCE_PRIORITY[a]);
  return {
    key: ch ? `ch:${ch}` : `src:${group[0]!.source}:${group[0]!.external_id}`,
    ch_number: ch,
    legal_name: pick(group.filter((record) => record.source === 'companies_house'), 'legal_name') ?? pick(group, 'legal_name'),
    trading_name: pick(group, 'trading_name'),
    address: pick(group, 'address'),
    postcode: pick(group, 'postcode'),
    city: pick(group, 'city'),
    phone: pick(group, 'phone'),
    email: pick(group, 'email'),
    website,
    facebook,
    instagram: pick(group, 'instagram'),
    sources,
    records: group,
    confidence: Math.max(...group.map((record) => record.confidence)),
    presence,
    potential_tidyrow_website_lead: isWebsiteLead(presence),
    cost_units: group.reduce((sum, record) => sum + record.cost_units, 0),
  };
}

export const PRESENCE_LABEL: Record<PresenceClass, string> = {
  website_facebook: 'WEBSITE + FACEBOOK',
  website_only: 'WEBSITE ONLY',
  facebook_only: 'FACEBOOK ONLY',
  none: 'NO WEBSITE / NO FACEBOOK',
};
