import type pg from 'pg';
import type { IdentityKey, IdentityKeyType, IdentityReport } from './identity.js';

/**
 * Growth v2: zapis rejestru tożsamości (tabele z migracji 020).
 *
 * Zasady bezpieczeństwa danych:
 *  - idempotencja: klucz (typ, wartość) jest unikalny; ponowny przebieg niczego nie dubluje;
 *  - BEZ automatycznych scaleń: gdy klucze jednej tożsamości z raportu wskazują na RÓŻNE zapisane tożsamości,
 *    powstaje propozycja `key_conflict` (decyzja człowieka), a brakujące klucze nie są dopisywane;
 *  - jedna transakcja z blokadą doradczą: dwa równoległe przebiegi nie tworzą podwójnych tożsamości;
 *  - nic poza tabelami rejestru nie jest zmieniane (companies, kandydaci i Tidyrow – bez zmian).
 */

export interface RegistrySyncSummary {
  identitiesCreated: number;
  identitiesMatched: number;
  keysAdded: number;
  proposalsCreated: number;
  conflicts: Array<{ displayName: string; storedIdentities: string[] }>;
  applied: boolean;
}

type Db = pg.PoolClient;

const LOCK_KEY = 'growth:identity_registry';
const HARD_KEYS = new Set<IdentityKeyType>(['ch_number', 'linkaro_company_id', 'discovery_candidate_id', 'tidyrow_firm_id', 'facebook_page_id']);

async function storedIdentitiesFor(db: Db, keys: readonly IdentityKey[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const rows = await db.query<{ key_type: string; key_value: string; identity_id: string }>(
    `SELECT key_type, key_value, identity_id::text FROM company_identity_keys
      WHERE (key_type, key_value) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [keys.map((key) => key.type), keys.map((key) => key.value)],
  );
  return new Map(rows.rows.map((row) => [`${row.key_type}:${row.key_value}`, row.identity_id]));
}

async function addKeys(db: Db, identityId: string, keys: readonly IdentityKey[], source: string): Promise<number> {
  let added = 0;
  for (const key of keys) {
    const result = await db.query(
      `INSERT INTO company_identity_keys (identity_id, key_type, key_value, source) VALUES ($1, $2, $3, $4)
       ON CONFLICT (key_type, key_value) DO NOTHING`,
      [identityId, key.type, key.value, source],
    );
    added += result.rowCount ?? 0;
  }
  return added;
}

async function propose(db: Db, a: string, b: string, reason: string, evidence: object): Promise<number> {
  const [low, high] = a < b ? [a, b] : [b, a];
  if (low === high) return 0;
  const result = await db.query(
    `INSERT INTO identity_merge_proposals (identity_low, identity_high, reason, evidence) VALUES ($1, $2, $3, $4)
     ON CONFLICT (identity_low, identity_high, reason) DO NOTHING`,
    [low, high, reason, JSON.stringify(evidence)],
  );
  return result.rowCount ?? 0;
}

/**
 * Synchronizuje raport tożsamości z rejestrem. Przy `apply=false` wykonuje te same zapytania w transakcji
 * i ją wycofuje (dry-run z prawdziwymi ograniczeniami bazy).
 */
export async function syncIdentityRegistry(pool: pg.Pool, report: IdentityReport, options: { apply: boolean; source?: string }): Promise<RegistrySyncSummary> {
  const source = options.source ?? 'identity_sync';
  const summary: RegistrySyncSummary = { identitiesCreated: 0, identitiesMatched: 0, keysAdded: 0, proposalsCreated: 0, conflicts: [], applied: options.apply };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [LOCK_KEY]);
    const storedByReportId = new Map<number, string>();

    for (const identity of report.identities) {
      // Dopasowanie i zapis WYŁĄCZNIE po kluczach twardych; domeny tylko przez uniqueDomains (wspólna domena nigdy nie scala).
      const keys = identity.keys.filter((key) => HARD_KEYS.has(key.type) && (key.type !== 'linkaro_company_id' || identity.companyIds.includes(key.value)));
      const stored = await storedIdentitiesFor(client, keys);
      const distinct = [...new Set(stored.values())];
      if (distinct.length > 1) {
        summary.conflicts.push({ displayName: identity.displayName, storedIdentities: distinct });
        for (const other of distinct.slice(1)) {
          summary.proposalsCreated += await propose(client, distinct[0]!, other, 'key_conflict', { displayName: identity.displayName, keys });
        }
        continue;
      }
      let identityId = distinct[0];
      if (identityId) summary.identitiesMatched += 1;
      else {
        identityId = (await client.query<{ id: string }>(
          `INSERT INTO company_identities (primary_company_id, display_name) VALUES ($1, $2) RETURNING id::text`,
          [identity.companyIds.length === 1 ? identity.companyIds[0] : null, identity.displayName],
        )).rows[0]!.id;
        summary.identitiesCreated += 1;
      }
      storedByReportId.set(identity.id, identityId);
      summary.keysAdded += await addKeys(client, identityId, keys.filter((key) => !stored.has(`${key.type}:${key.value}`)), source);
    }

    for (const { identityId, domain } of report.uniqueDomains) {
      const stored = storedByReportId.get(identityId);
      if (!stored) continue;
      const existing = await storedIdentitiesFor(client, [{ type: 'domain', value: domain }]);
      const owner = existing.get(`domain:${domain}`);
      if (!owner) summary.keysAdded += await addKeys(client, stored, [{ type: 'domain', value: domain }], source);
      else if (owner !== stored) summary.proposalsCreated += await propose(client, owner, stored, 'domain_only', { domain });
    }

    for (const proposal of report.proposals) {
      const ids = [...new Set(proposal.identityIds.map((id) => storedByReportId.get(id)).filter((id): id is string => Boolean(id)))];
      for (const other of ids.slice(1)) summary.proposalsCreated += await propose(client, ids[0]!, other, proposal.reason, { detail: proposal.detail });
    }

    await client.query(options.apply ? 'COMMIT' : 'ROLLBACK');
    return summary;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Wyszukanie tożsamości po dowolnych kluczach (deduplikacja przed utworzeniem rekordu w LINKARO lub Tidyrow). */
export async function findIdentities(db: pg.Pool | pg.PoolClient, keys: ReadonlyArray<{ type: IdentityKeyType; value: string }>): Promise<Array<{ identityId: string; matchedBy: string[] }>> {
  if (keys.length === 0) return [];
  const rows = await db.query<{ identity_id: string; key_type: string }>(
    `SELECT identity_id::text, key_type FROM company_identity_keys
      WHERE (key_type, key_value) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
    [keys.map((key) => key.type), keys.map((key) => key.value)],
  );
  const byIdentity = new Map<string, string[]>();
  for (const row of rows.rows) byIdentity.set(row.identity_id, [...(byIdentity.get(row.identity_id) ?? []), row.key_type]);
  return [...byIdentity].map(([identityId, matchedBy]) => ({ identityId, matchedBy }));
}
