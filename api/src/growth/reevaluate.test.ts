import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { reevaluateCandidates } from './reevaluate.js';
import type { PageFetcher } from '../enrichment/fetcher.js';

test('--apply na bazie produkcyjnej (mala_baza) jest odrzucane przed jakimkolwiek zapytaniem', async () => {
  const noDb = { query: () => { throw new Error('nie powinno być zapytań'); } } as unknown as pg.Pool;
  await assert.rejects(reevaluateCandidates(noDb, { limit: 10, databaseName: 'mala_baza', apply: true }), /tylko na bazie testowej/);
});

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

async function snapshot(pool: pg.Pool): Promise<string> {
  const r = await pool.query<{ s: string }>(`SELECT md5(string_agg(id::text || status, ',' ORDER BY id)) AS s FROM discovery_candidates`);
  return r.rows[0]!.s;
}

/** Rejestruje zapytania zapisujące wysłane przez pulę (inne pliki testów piszą równolegle, więc liczniki tabel nie są wiarygodne). */
function recordWrites(pool: pg.Pool): string[] {
  const writes: string[] = [];
  // Każdy nowy klient puli (także ten używany wewnętrznie przez pool.query) dostaje podsłuch zapytań.
  pool.on('connect', (client) => {
    const original = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const first = args[0];
      const text = typeof first === 'string' ? first : (first as { text?: string } | undefined)?.text ?? '';
      if (/^\s*(insert|update|delete|alter|create|drop|truncate)\b/i.test(text)) writes.push(text);
      return original(...args);
    };
  });
  return writes;
}

integration('dry-run offline na kopii: nic nie zapisuje, zero sieci, raportuje statusy i propozycje', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const writes = recordWrites(pool);
  try {
    const before = await snapshot(pool);
    const summary = await reevaluateCandidates(pool, { limit: 2000, databaseName: 'mala_test_growth' });
    assert.deepEqual(writes, [], 'dry-run nie wysyła zapytań zapisujących');
    assert.equal(summary.mode, 'offline');
    assert.equal(summary.applied, false);
    assert.ok(summary.total > 0);
    assert.equal(Object.values(summary.byProposal).reduce((a, b) => a + b, 0), summary.total);
    assert.ok(!('recoverable_confirmed' in summary.byProposal), 'offline nie potwierdza żadnej strony');
    assert.equal(await snapshot(pool), before);
  } finally {
    await pool.end();
  }
});

integration('--fetch z fałszywym fetcherem i --apply na kopii: zapis findingów i filtra, statusy kandydatów bez zmian', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const statuses = async () => (await pool.query<{ s: string }>(`SELECT md5(string_agg(id::text || status, ',' ORDER BY id)) AS s FROM discovery_candidates`)).rows[0]!.s;
  const fetcher: PageFetcher = { fetchHtml: async () => ({ ok: false, reason: 'network' }) };
  try {
    const before = await statuses();
    const summary = await reevaluateCandidates(pool, { limit: 5, databaseName: 'mala_test_growth', apply: true, fetcher, hasDns: async () => false });
    assert.equal(summary.applied, true);
    assert.equal(summary.mode, 'fetch');
    assert.equal(await statuses(), before);
  } finally {
    await pool.query(`UPDATE discovery_candidates SET prefilter_status = NULL, prefilter_reasons = NULL, prefilter_checked_at = NULL`);
    await pool.end();
  }
});
