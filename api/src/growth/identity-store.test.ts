import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { Identity, IdentityReport } from './identity.js';
import { findIdentities, syncIdentityRegistry } from './identity-store.js';
import { assertTestDatabase } from './identity-sources.js';

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

const identity = (id: number, name: string, candidateId: string, ch?: string): Identity => ({
  id,
  displayName: name,
  keys: [{ type: 'discovery_candidate_id', value: candidateId }, ...(ch ? [{ type: 'ch_number' as const, value: ch }] : [])],
  companyIds: [],
  candidateIds: [candidateId],
  tidyrowFirmIds: [],
});
const report = (identities: Identity[], extra: Partial<IdentityReport> = {}): IdentityReport => ({
  identities, tidyrow: [], proposals: [], duplicateRisks: [], ignoredSharedDomains: [], uniqueDomains: [], ...extra,
});

async function cleanup(pool: pg.Pool, values: string[]): Promise<void> {
  await pool.query(
    `DELETE FROM company_identities WHERE id IN (SELECT identity_id FROM company_identity_keys WHERE key_value = ANY($1))`,
    [values],
  );
}

test('assertTestDatabase allows only mala_test* databases', () => {
  assert.doesNotThrow(() => assertTestDatabase('postgres://u@h:1/mala_test_growth'));
  assert.throws(() => assertTestDatabase('postgres://u@h:1/mala_baza'));
  assert.throws(() => assertTestDatabase('postgres://u@h:1/mala_test-x'));
});

integration('dry-run leaves nothing; apply is idempotent; shared domain never merges', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const [a, b] = [randomUUID(), randomUUID()];
  const domain = `shared-${a.slice(0, 8)}.example`;
  const input = report([identity(1, 'kelros Ltd', a), identity(2, 'Beta Ltd', b)], { uniqueDomains: [{ identityId: 1, domain }] });
  try {
    const dry = await syncIdentityRegistry(pool, input, { apply: false });
    assert.equal(dry.identitiesCreated, 2);
    assert.equal((await findIdentities(pool, [{ type: 'discovery_candidate_id', value: a }])).length, 0, 'dry-run rolled back');

    const first = await syncIdentityRegistry(pool, input, { apply: true });
    assert.deepEqual([first.identitiesCreated, first.keysAdded, first.proposalsCreated], [2, 3, 0]);
    const again = await syncIdentityRegistry(pool, input, { apply: true });
    assert.deepEqual([again.identitiesCreated, again.identitiesMatched, again.keysAdded, again.proposalsCreated], [0, 2, 0, 0]);

    // Druga tożsamość „zgłasza” tę samą domenę: propozycja, nie scalenie.
    const claim = await syncIdentityRegistry(pool, report([identity(1, 'kelros Ltd', a), identity(2, 'Beta Ltd', b)], { uniqueDomains: [{ identityId: 2, domain }] }), { apply: true });
    assert.equal(claim.proposalsCreated, 1);
    assert.equal(claim.keysAdded, 0);
    const owners = await findIdentities(pool, [{ type: 'discovery_candidate_id', value: a }, { type: 'discovery_candidate_id', value: b }]);
    assert.equal(owners.length, 2, 'still two identities');
  } finally {
    await cleanup(pool, [a, b]);
    await pool.end();
  }
});

integration('keys pointing at two stored identities create a proposal and add no keys', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const [a, b] = [randomUUID(), randomUUID()];
  const ch = `ZZ${a.replace(/\D/g, '').padEnd(6, '0').slice(0, 6)}`;
  try {
    await syncIdentityRegistry(pool, report([identity(1, 'kelros Ltd', a), identity(2, 'kelros Limited', b, ch)]), { apply: true });
    // Raport twierdzi, że kandydat A ma numer CH należący do zapisanej tożsamości B.
    const result = await syncIdentityRegistry(pool, report([identity(1, 'kelros Ltd', a, ch)]), { apply: true });
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.proposalsCreated, 1);
    assert.equal(result.keysAdded, 0);
    const byCh = await findIdentities(pool, [{ type: 'ch_number', value: ch }]);
    assert.equal(byCh.length, 1);
  } finally {
    await cleanup(pool, [a, b]);
    await pool.end();
  }
});

integration('site findings: an automatic check never overwrites a manual (human) entry; a manual correction still can', async () => {
  const { upsertFinding } = await import('./findings-store.js');
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const domain = `manual-guard-${Date.now()}.example`;
  const evidence = (category: 'CONFIRMED' | 'REJECT', score: number) => ({ category, score, signals: [], nameEvidence: null, hardEvidence: [], blockers: [], version: 'test' }) as never;
  try {
    const company = (await pool.query<{ id: string }>('SELECT id FROM companies ORDER BY id LIMIT 1')).rows[0];
    assert.ok(company, 'test copy needs a company');
    await upsertFinding(pool, { companyId: company.id }, { url: `https://${domain}/`, domain, source: 'manual', evidence: evidence('CONFIRMED', 100) });
    await upsertFinding(pool, { companyId: company.id }, { url: `https://${domain}/`, domain, source: 'known', evidence: evidence('REJECT', 5) });
    let row = (await pool.query('SELECT source, level, score FROM candidate_site_findings WHERE company_id = $1 AND domain = $2', [company.id, domain])).rows[0];
    assert.deepEqual(row, { source: 'manual', level: 'confirmed', score: 100 }, 'automatic result did not overwrite the human entry');
    await upsertFinding(pool, { companyId: company.id }, { url: `https://${domain}/`, domain, source: 'manual', evidence: evidence('REJECT', 0) });
    row = (await pool.query('SELECT source, level FROM candidate_site_findings WHERE company_id = $1 AND domain = $2', [company.id, domain])).rows[0];
    assert.deepEqual(row, { source: 'manual', level: 'reject' });
  } finally {
    await pool.query('DELETE FROM candidate_site_findings WHERE domain = $1', [domain]).catch(() => undefined);
    await pool.end();
  }
});
