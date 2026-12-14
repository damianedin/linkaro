import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { recordPostAuditHistory } from './post-audit-history.js';

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

integration('lead intelligence history (024): dry-run writes nothing; apply appends post-audit next to the kept pre-audit; idempotent; append-only; lead_assessments unchanged', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const key = `ch:HT${String(Date.now()).slice(-6)}`;
  try {
    const lead = (await pool.query<{ id: string }>(
      `INSERT INTO lead_assessments (identity_key, display_name, tidyrow_lead_score, lead_reasons, recommended_service, recommended_package, estimated_price_from, basis)
            VALUES ($1, 'History Test Ltd', 80, '{WEAK_WEBSITE,NO_LEAD_CAPTURE}', 'website_rebuild', 'rescue', 1495, 'homepage_signals') RETURNING id::text`, [key])).rows[0]!;
    const snapshot = async () => (await pool.query('SELECT tidyrow_lead_score, lead_reasons, recommended_package, estimated_price_from FROM lead_assessments WHERE id = $1', [lead.id])).rows[0];
    const before = await snapshot();
    const history = async () => (await pool.query<{ phase: string; tidyrow_lead_score: number; price_source: string; audit_id: number | null }>(
      'SELECT phase, tidyrow_lead_score, price_source, audit_id FROM lead_assessment_history WHERE lead_assessment_id = $1 ORDER BY id', [lead.id])).rows;
    const file = { version: 1, kind: 'tidyrow_post_audit_lead_intelligence', generated_at: 'x', items: [{
      lead_id: lead.id, identity_key: key, state: 'final', score: 65, reasons: ['WEAK_WEBSITE'], recommended_service: 'website_rebuild', package: 'rebuild', price_from: 995,
      audit: { firm_id: 'f-ht', audit_id: 71, score: 41, date: '2026-12-11T13:15:11Z', status: 'ok' } }] };
    const options = { databaseName: new URL(url!).pathname.slice(1), recordedBy: 'test' };

    const dry = await recordPostAuditHistory(pool, file, { ...options, apply: false });
    assert.deepEqual([dry.applied, dry.counts.insert, dry.rows[0]!.pre_audit_backfill], [false, 1, true]);
    assert.equal((await history()).length, 0, 'dry-run writes nothing');

    await recordPostAuditHistory(pool, file, { ...options, apply: true });
    assert.deepEqual((await history()).map((row) => [row.phase, row.tidyrow_lead_score, row.price_source, row.audit_id]),
      [['pre_audit', 80, 'lead_intelligence_pre_audit', null], ['post_audit', 65, 'pricing_engine', 71]]);
    assert.deepEqual(await snapshot(), before, 'pre-audit assessment in lead_assessments is not overwritten');

    const again = await recordPostAuditHistory(pool, file, { ...options, apply: true });
    assert.equal(again.counts.skip_already_recorded, 1);
    assert.equal((await history()).length, 2, 'same audit is not recorded twice');
    await assert.rejects(pool.query(`UPDATE lead_assessment_history SET tidyrow_lead_score = 1 WHERE lead_assessment_id = $1`, [lead.id]), /append-only/);
    await assert.rejects(recordPostAuditHistory(pool, file, { ...options, databaseName: 'mala_baza', apply: true }), /mala_test/);
  } finally {
    await pool.query('DELETE FROM lead_assessments WHERE identity_key = $1', [key]);
    await pool.end();
  }
});
