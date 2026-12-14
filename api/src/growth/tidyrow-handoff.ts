import type { IdentityReport, TidyrowFirmRecord } from './identity.js';

/**
 * Growth v2 / P3: plan przekazania LINKARO → Tidyrow (TYLKO PLAN, bez zapisu w żadnej bazie).
 *
 *   LINKARO verified company → rejestr tożsamości → deduplikacja → kandydat Tidyrow → kolejka audytów
 *
 * Tidyrow synchronizuje firmy po `firm_id = companies.id` i deduplikuje tylko po firm_id. Gdy firma była wcześniej
 * wpisem lokalnym kluczowanym id KANDYDATA (16 firm `local_verified`), synchronizacja dodałaby drugi wpis i drugi audyt.
 * Ten plan wykrywa takie przypadki przez rejestr tożsamości (`alias_needed`) i domenę (`duplicate_domain`) ZANIM
 * ktokolwiek uruchomi synchronizację. Scoring Tidyrow i istniejące audyty nie są dotykane.
 */

export type HandoffAction =
  /** Firma już jest w Tidyrow pod własnym id – synchronizacja tylko aktualizuje. */
  | 'in_tidyrow'
  /** Nowa dla Tidyrow: zwykła synchronizacja doda ją i zakolejkuje audyt (nie uruchamiane tutaj). */
  | 'sync_will_add'
  /** Ta sama firma jest w Tidyrow pod innym kluczem (np. id kandydata) – przed synchronizacją potrzebny alias (decyzja). */
  | 'alias_needed'
  /** Inna firma w Tidyrow ma tę samą domenę – przegląd człowieka, bez dodawania. */
  | 'duplicate_domain'
  /** Brak strony confirmed/probable – Tidyrow jej nie audytuje. */
  | 'not_eligible';

/** Status przekazania w języku procesu: new / already_exists / alias_needed / conflict (+ not_eligible). */
export type HandoffStatus = 'new' | 'already_exists' | 'alias_needed' | 'conflict' | 'not_eligible';

export interface HandoffCompany {
  id: string;
  name: string;
  website: string | null;
  website_status: string | null;
}

export interface HandoffItem {
  companyId: string;
  name: string;
  website: string | null;
  action: HandoffAction;
  status: HandoffStatus;
  tidyrowFirmIds: string[];
  detail: string;
  /**
   * Dla alias_needed: alias companies.id → istniejący firm_id (zwykle id kandydata). Zachowuje historię audytów Tidyrow
   * i sprawia, że synchronizacja aktualizuje istniejący wpis zamiast tworzyć duplikat. Polecenie Tidyrow (dry-run domyślnie).
   */
  alias: { alias: string; target: string; command: string } | null;
}

export interface HandoffPlan {
  items: HandoffItem[];
  byAction: Record<HandoffAction, number>;
  byStatus: Record<HandoffStatus, number>;
  /** Wpisy Tidyrow bez firmy w LINKARO (np. lokalne wpisy kandydatów) – informacyjnie. */
  tidyrowWithoutCompany: string[];
}

const ELIGIBLE = new Set(['confirmed', 'probable']);

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

export function planTidyrowHandoff(input: { companies: readonly HandoffCompany[]; tidyrowFirms: readonly TidyrowFirmRecord[]; identities: IdentityReport }): HandoffPlan {
  const firmIds = new Set(input.tidyrowFirms.map((firm) => firm.firm_id));
  const firmsByHost = new Map<string, string[]>();
  for (const firm of input.tidyrowFirms) {
    const host = hostOf(firm.website);
    if (host) firmsByHost.set(host, [...(firmsByHost.get(host) ?? []), firm.firm_id]);
  }
  const identityByCompany = new Map<string, IdentityReport['identities'][number]>();
  for (const identity of input.identities.identities) for (const id of identity.companyIds) identityByCompany.set(id, identity);

  const items: HandoffItem[] = input.companies.map((company) => withStatus(decide(company)));

  function withStatus(item: Omit<HandoffItem, 'status' | 'alias'>): HandoffItem {
    const status: HandoffStatus =
      item.action === 'sync_will_add' ? 'new'
        : item.action === 'in_tidyrow' ? 'already_exists'
          : item.action === 'not_eligible' ? 'not_eligible'
            // Dwa istniejące wpisy jednej firmy albo jedna tożsamość z kilkoma wpisami / cudza domena → decyzja człowieka.
            : item.action === 'alias_needed' && item.tidyrowFirmIds.length === 1 && !item.tidyrowFirmIds.includes(item.companyId) ? 'alias_needed'
              : 'conflict';
    const target = status === 'alias_needed' ? item.tidyrowFirmIds[0]! : null;
    return { ...item, status, alias: target ? { alias: item.companyId, target, command: `node dist/cli.js alias ${item.companyId} ${target}` } : null };
  }

  function decide(company: HandoffCompany): Omit<HandoffItem, 'status' | 'alias'> {
    const base = { companyId: company.id, name: company.name, website: company.website };
    const linked = (identityByCompany.get(company.id)?.tidyrowFirmIds ?? []).filter((id) => id !== company.id);
    if (firmIds.has(company.id)) {
      // Już w Tidyrow – ale druga pozycja tej samej tożsamości to istniejący duplikat (dwa audyty jednej firmy).
      return linked.length > 0
        ? { ...base, action: 'alias_needed', tidyrowFirmIds: [company.id, ...linked], detail: 'duplikat w Tidyrow: ta sama tożsamość pod dwoma firm_id' }
        : { ...base, action: 'in_tidyrow', tidyrowFirmIds: [company.id], detail: 'firm_id = companies.id' };
    }
    if (!company.website || !ELIGIBLE.has(company.website_status ?? '')) {
      return { ...base, action: 'not_eligible', tidyrowFirmIds: [], detail: `website_status=${company.website_status ?? 'null'}` };
    }
    if (linked.length > 0) return { ...base, action: 'alias_needed', tidyrowFirmIds: linked, detail: 'ta sama tożsamość w Tidyrow pod innym firm_id' };
    const sameHost = (firmsByHost.get(hostOf(company.website) ?? '') ?? []).filter((id) => id !== company.id);
    if (sameHost.length > 0) return { ...base, action: 'duplicate_domain', tidyrowFirmIds: sameHost, detail: `domena ${hostOf(company.website)} już w Tidyrow` };
    return { ...base, action: 'sync_will_add', tidyrowFirmIds: [], detail: 'nowa firma – zwykła synchronizacja Tidyrow' };
  }

  const byStatus = { new: 0, already_exists: 0, alias_needed: 0, conflict: 0, not_eligible: 0 } satisfies Record<HandoffStatus, number>;
  for (const item of items) byStatus[item.status] += 1;
  const byAction = { in_tidyrow: 0, sync_will_add: 0, alias_needed: 0, duplicate_domain: 0, not_eligible: 0 } satisfies Record<HandoffAction, number>;
  for (const item of items) byAction[item.action] += 1;
  const companyIds = new Set(input.companies.map((company) => company.id));
  const tidyrowWithoutCompany = input.tidyrowFirms
    .filter((firm) => !companyIds.has(firm.firm_id) && !items.some((item) => item.tidyrowFirmIds.includes(firm.firm_id)))
    .map((firm) => firm.firm_id);
  return { items, byAction, byStatus, tidyrowWithoutCompany };
}
