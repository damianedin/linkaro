import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { promoteQueuedCompany } from './queue-runner.js';
import type { SiteResult } from './runner.js';

/**
 * Test integracyjny przeniesienia z kolejki do bazy firm. Uruchamiany TYLKO z TEST_QUEUE_DATABASE_URL wskazującym
 * KOPIĘ bazy z migracjami 011–013 (nigdy produkcję). Tworzy własną firmę testową i sprząta po sobie.
 */
const url = process.env.TEST_QUEUE_DATABASE_URL;
const skip = url ? false : 'Brak TEST_QUEUE_DATABASE_URL: pominięto test integracyjny kolejki';

const NUMBER = 'ZZ990001';
let pool: pg.Pool;
let queuedId: string;

const site: SiteResult['site'] = {
  url: 'https://zz-test-cleaning.example/',
  domain: 'zz-test-cleaning.example',
  level: 'confirmed',
  method: 'search_provider',
  pages: [],
  evidence: { checkedPages: ['https://zz-test-cleaning.example/'] } as unknown as SiteResult['site']['evidence'],
};

async function cleanup(): Promise<void> {
  await pool.query(`DELETE FROM company_emails WHERE company_id IN (SELECT id FROM companies WHERE company_number = $1)`, [NUMBER]);
  await pool.query(`DELETE FROM company_websites WHERE company_id IN (SELECT id FROM companies WHERE company_number = $1)`, [NUMBER]);
  await pool.query(`DELETE FROM companies WHERE company_number = $1`, [NUMBER]);
  await pool.query(`DELETE FROM companies_awaiting_contact WHERE company_number = $1`, [NUMBER]);
}

before(async () => {
  if (!url) return;
  pool = new pg.Pool({ connectionString: url, max: 4 });
  const db = await pool.query<{ db: string }>('SELECT current_database() AS db');
  if (!db.rows[0]?.db.startsWith('mala_test')) throw new Error('TEST_QUEUE_DATABASE_URL musi wskazywać kopię mala_test_*');
  await cleanup();
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO companies_awaiting_contact (source_code, source_ref, name, name_norm, company_number, postcode, postcode_outward, city, moved_reason)
     VALUES ('companies_house', 'ZZ-TEST-1', 'ZZ TEST CLEANING LTD', 'zz test cleaning', $1, 'IV1 1AA', 'IV1', 'Inverness', 'no_email_companies_house')
     RETURNING id`,
    [NUMBER],
  );
  queuedId = inserted.rows[0]!.id;
});

after(async () => {
  if (!url) return;
  await cleanup();
  await pool.end();
});

test('vornvex z kolejki z numerem CH przechodzi do bazy z tym samym id i znika z kolejki', { skip }, async () => {
  const result = await promoteQueuedCompany(
    pool,
    queuedId,
    site,
    { email: 'Info@ZZ-Test-Cleaning.example', sourcePageUrl: 'https://zz-test-cleaning.example/contact', kind: 'general', mxStatus: 'ok' },
    new Date(),
  );
  assert.deepEqual(result, { outcome: 'promoted', companyId: queuedId });

  const inBase = await pool.query(`SELECT id, email, domain, website_status, enrichment_status, source_code FROM companies WHERE company_number = $1`, [NUMBER]);
  assert.equal(inBase.rowCount, 1, 'dokładnie jedna vornvex w bazie');
  assert.equal(inBase.rows[0].id, queuedId, 'id zachowane');
  assert.equal(inBase.rows[0].email, 'info@zz-test-cleaning.example');
  assert.equal(inBase.rows[0].website_status, 'confirmed');
  assert.equal(inBase.rows[0].source_code, 'companies_house', 'źródło zachowane');

  const inQueue = await pool.query(`SELECT 1 FROM companies_awaiting_contact WHERE company_number = $1`, [NUMBER]);
  assert.equal(inQueue.rowCount, 0, 'vornvex usunięta z kolejki po przeniesieniu');

  const proof = await pool.query(`SELECT 1 FROM company_emails WHERE company_id = $1`, [queuedId]);
  assert.equal(proof.rowCount, 1, 'dowód e-maila zapisany');
});

test('drugie przeniesienie tej samej firmy nic nie robi (firmy już nie ma w kolejce)', { skip }, async () => {
  const result = await promoteQueuedCompany(
    pool,
    queuedId,
    site,
    { email: 'info@zz-test-cleaning.example', sourcePageUrl: 'https://zz-test-cleaning.example/contact', kind: 'general', mxStatus: 'ok' },
    new Date(),
  );
  assert.deepEqual(result, { outcome: 'gone' });
  const inBase = await pool.query(`SELECT 1 FROM companies WHERE company_number = $1`, [NUMBER]);
  assert.equal(inBase.rowCount, 1);
});
