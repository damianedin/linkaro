import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { collectGrowthMetrics } from './growth-metrics.js';

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

integration('panel metrics read the copy in a read-only transaction and match direct counts', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const metrics = await collectGrowthMetrics(pool, new Date('2026-12-10T09:00:00Z'));
    const direct = (await pool.query<{ c: number; k: number }>('SELECT (SELECT count(*) FROM companies)::int AS c, (SELECT count(*) FROM discovery_candidates)::int AS k')).rows[0]!;
    assert.equal(metrics.companies.total, direct.c);
    assert.equal(metrics.candidates.total, direct.k);
    assert.equal(metrics.brave?.month, '2026-12');
    assert.ok(metrics.findings, 'tabele v2 obecne na kopii');
    assert.ok(metrics.identity);
  } finally {
    await pool.end();
  }
});
