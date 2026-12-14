import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { ClaimError } from './claims.js';
import { applyOwnerUpdates, decideClaim, proposeOwnerUpdate, startEmailVerification, submitClaim, verifyByOfficer, verifyClaimCode } from './claims-store.js';

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;
const NOW = new Date('2026-12-10T10:00:00Z');

interface Original { id: string; domain: string; website: string | null; email: string; phone: string | null; website_status: string; website_source_url: string | null; website_retrieved_at: Date | null }

async function withCompany(pool: pg.Pool, offset: number, work: (company: Original) => Promise<void>): Promise<void> {
  const exists = (await pool.query<{ ok: boolean }>(`SELECT to_regclass('public.business_claims') IS NOT NULL AS ok`)).rows[0]!.ok;
  if (!exists) return; // 021 nie zastosowana na tej kopii
  const company = (await pool.query<Original>(
    `SELECT id, domain, website, email, phone, website_status, website_source_url, website_retrieved_at FROM companies
      WHERE domain IS NOT NULL AND id NOT IN (SELECT company_id FROM business_claims WHERE company_id IS NOT NULL) ORDER BY id OFFSET $1 LIMIT 1`, [offset],
  )).rows[0]!;
  try {
    await work(company);
  } finally {
    await pool.query('DELETE FROM business_claims WHERE company_id = $1', [company.id]);
    await pool.query(
      `UPDATE companies SET website = $2, domain = $3, email = $4, phone = $5, website_status = $6, website_source_url = $7, website_retrieved_at = $8 WHERE id = $1`,
      [company.id, company.website, company.domain, company.email, company.phone, company.website_status, company.website_source_url, company.website_retrieved_at],
    );
  }
}

integration('email-domain claim: code flow, human approval, owner updates applied to the company', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    await withCompany(pool, 3, async (company) => {
      await assert.rejects(submitClaim(pool, { companyId: company.id, name: 'Jane Smith', email: 'user49@gmail.com', method: 'email_domain' }), ClaimError);
      const claimId = await submitClaim(pool, { companyId: company.id, name: 'Jane Smith', email: `jane@${company.domain}`, method: 'email_domain' });
      await assert.rejects(submitClaim(pool, { companyId: company.id, name: 'John Smith', email: `john@${company.domain}`, method: 'email_domain' }), /business_claims_one_active/);

      const { code } = await startEmailVerification(pool, claimId, NOW);
      const stored = (await pool.query<{ code_hash: string }>('SELECT code_hash FROM business_claims WHERE id = $1', [claimId])).rows[0]!;
      assert.notEqual(stored.code_hash, code, 'only the hash is stored');
      assert.equal(await verifyClaimCode(pool, claimId, code === '000000' ? '900039' : '000000', NOW), 'wrong');
      assert.equal(await verifyClaimCode(pool, claimId, code, NOW), 'ok');

      await assert.rejects(proposeOwnerUpdate(pool, claimId, 'phone', '0113 000 0000'), /po zatwierdzeniu/);
      await assert.rejects(decideClaim(pool, claimId, { approve: true, decidedBy: 'n8n' }), /człowiek/);
      await decideClaim(pool, claimId, { approve: true, decidedBy: 'owner', note: 'test' });

      await proposeOwnerUpdate(pool, claimId, 'website', `https://www.${company.domain}/`);
      await proposeOwnerUpdate(pool, claimId, 'phone', '0113 000 0000');
      await proposeOwnerUpdate(pool, claimId, 'opening_hours', 'Mon–Fri 9–5');
      await assert.rejects(proposeOwnerUpdate(pool, claimId, 'website', 'javascript:alert(1)'), ClaimError);
      const result = await applyOwnerUpdates(pool, claimId, 'owner');
      assert.deepEqual(result, { applied: 3, companyFields: ['website', 'phone'] });
      const after = (await pool.query<{ website_status: string; phone: string; website_source_url: string }>('SELECT website_status, phone, website_source_url FROM companies WHERE id = $1', [company.id])).rows[0]!;
      assert.equal(after.website_status, 'confirmed');
      assert.equal(after.phone, '0113 000 0000');
      assert.match(after.website_source_url, /^claim:/);
      assert.equal((await applyOwnerUpdates(pool, claimId, 'owner')).applied, 0, 'idempotent');
    });
  } finally {
    await pool.end();
  }
});

integration('officer claim: name must match an active director; rejected claim is final', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    await withCompany(pool, 4, async (company) => {
      const claimId = await submitClaim(pool, { companyId: company.id, name: 'Jane Smith', email: 'user49@gmail.com', method: 'companies_house_officer' });
      await assert.rejects(startEmailVerification(pool, claimId, NOW), ClaimError);
      assert.equal(await verifyByOfficer(pool, claimId, ['DOE, John']), false);
      assert.equal(await verifyByOfficer(pool, claimId, ['SMITH, Jane Mary']), true);
      await decideClaim(pool, claimId, { approve: false, decidedBy: 'owner', note: 'brak dokumentu' });
      await assert.rejects(decideClaim(pool, claimId, { approve: true, decidedBy: 'owner' }), ClaimError);
    });
  } finally {
    await pool.end();
  }
});
