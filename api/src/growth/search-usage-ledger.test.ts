import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { BraveSearchProvider } from '../enrichment/brave-search.js';
import { SearchHaltedError } from '../enrichment/search.js';
import { hashQuery, InMemorySearchUsageLedger, PgSearchUsageLedger, usageMonth } from './search-usage-ledger.js';

const NOW = () => new Date('2026-12-10T03:00:00Z');
const okFetch = (async () => new Response(JSON.stringify({ web: { results: [{ url: 'https://vexbren.fictional/' }] } }), { status: 200 })) as unknown as typeof fetch;
const statusFetch = (status: number) => (async () => new Response('{}', { status })) as unknown as typeof fetch;

function brave(ledger: InMemorySearchUsageLedger | PgSearchUsageLedger, fetchImpl: typeof fetch = okFetch, monthlyLimit = 3) {
  return new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY-real', fetchImpl, monthlyLimit, now: NOW, ledger });
}

test('restart API: nowa instancja adaptera z tym samym licznikiem widzi zużycie i zatrzymuje się na limicie', async () => {
  const ledger = new InMemorySearchUsageLedger();
  const first = brave(ledger);
  await first.beginBatch();
  await first.search('a', 5);
  await first.search('b', 5);
  // „Restart”: nowy obiekt, licznik w pamięci procesu pusty, ale licznik trwały ma 2 wpisy.
  const second = brave(ledger);
  await second.beginBatch();
  await second.search('c', 5);
  await assert.rejects(second.search('d', 5), SearchHaltedError);
  const third = brave(ledger);
  await assert.rejects(third.beginBatch(), SearchHaltedError);
  assert.equal(ledger.rows.length, 3);
});

test('bez trwałego licznika (flaga wyłączona) restart zeruje licznik – zachowanie dotychczasowe', async () => {
  const a = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY-real', fetchImpl: okFetch, monthlyLimit: 1, now: NOW });
  await a.beginBatch();
  await a.search('a', 5);
  await assert.rejects(a.search('b', 5), SearchHaltedError);
  const b = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY-real', fetchImpl: okFetch, monthlyLimit: 1, now: NOW });
  await b.beginBatch();
});

test('licznik niedostępny (np. migracja 019 niezastosowana): fail closed, zero żądań HTTP', async () => {
  const ledger = new InMemorySearchUsageLedger();
  ledger.failWith = new Error('relation "search_usage" does not exist');
  let calls = 0;
  const counting = (async () => { calls += 1; return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
  const provider = brave(ledger, counting);
  await assert.rejects(provider.beginBatch(), SearchHaltedError);
  assert.equal(provider.halted, true);
  await assert.rejects(provider.search('x', 5), SearchHaltedError);
  assert.equal(calls, 0);
});

test('awaria licznika między beginBatch a search: fail closed przed żądaniem', async () => {
  const ledger = new InMemorySearchUsageLedger();
  let calls = 0;
  const counting = (async () => { calls += 1; return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
  const provider = brave(ledger, counting);
  await provider.beginBatch();
  ledger.failWith = new Error('db down');
  await assert.rejects(provider.search('x', 5), SearchHaltedError);
  assert.equal(calls, 0);
});

test('wynik i kod HTTP są zapisywane; 429 zatrzymuje adapter z wynikiem halted; kontekst kandydata i skrót zapytania', async () => {
  const ledger = new InMemorySearchUsageLedger();
  const ok = brave(ledger);
  await ok.beginBatch();
  await ok.search('treycor Edinburgh', 5, { usage: { subjectId: 'cand-1', kind: 'site_search' } });
  assert.equal(ledger.rows[0]?.outcome, 'ok');
  assert.equal(ledger.rows[0]?.httpStatus, 200);
  assert.deepEqual(ledger.rows[0]?.context, { subjectId: 'cand-1', kind: 'site_search' });
  assert.equal(ledger.rows[0]?.queryHash, hashQuery('treycor edinburgh'));

  const limited = brave(ledger, statusFetch(429), 10);
  await limited.beginBatch();
  await assert.rejects(limited.search('q', 5), SearchHaltedError);
  assert.equal(ledger.rows[1]?.outcome, 'halted');
  assert.equal(ledger.rows[1]?.httpStatus, 429);
  assert.equal(limited.halted, true);

  const failing = brave(ledger, statusFetch(500), 10);
  await failing.beginBatch();
  await assert.rejects(failing.search('q', 5));
  assert.equal(ledger.rows[2]?.outcome, 'http_error');
});

test('nowy miesiąc ma osobny limit', async () => {
  const ledger = new InMemorySearchUsageLedger();
  const dec = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY-real', fetchImpl: okFetch, monthlyLimit: 1, now: NOW, ledger });
  await dec.beginBatch();
  await dec.search('a', 5);
  const jan = new BraveSearchProvider({ apiKey: 'PLACEHOLDER_TEST_KEY-real', fetchImpl: okFetch, monthlyLimit: 1, now: () => new Date('2027-01-01T00:00:00Z'), ledger });
  await jan.beginBatch();
  await jan.search('b', 5);
  assert.deepEqual(ledger.rows.map((r) => r.month), ['2026-12', '2027-01']);
});

// ---------- integracja z PostgreSQL (tylko izolowana baza testowa z migracją 019) ----------

const url = process.env.GROWTH_TEST_DATABASE_URL;
const integration = url && /\/mala_test[a-z_]*$/.test(new URL(url).pathname) ? test : test.skip;

integration('PostgreSQL: rezerwacje równoległe nie przekraczają limitu; restart odczytuje stan z bazy; brak klucza w zapisie', async () => {
  const pool = new pg.Pool({ connectionString: url, max: 6 });
  const provider = `brave` as const;
  // Miesiące z odległej przyszłości (format YYYY-MM wymagany przez CHECK), sprzątane na końcu.
  const month = `2098-${String(1 + (Date.now() % 12)).padStart(2, '0')}`;
  const otherMonth = month.replace('2098', '2097');
  try {
    const ledger = new PgSearchUsageLedger(pool);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => ledger.reserve(provider, month, 4, `q${i}`, { kind: 'other', subjectId: 'not-a-uuid' })));
    assert.equal(results.filter((r) => r !== null).length, 4);
    assert.equal(await new PgSearchUsageLedger(pool).monthUsed(provider, month), 4);
    const first = results.find((r) => r !== null)!;
    await ledger.finish(first.id, 'ok', 200);
    const row = (await pool.query(`SELECT * FROM search_usage WHERE id = $1`, [first.id])).rows[0];
    assert.equal(row.outcome, 'ok');
    assert.equal(row.http_status, 200);
    assert.equal(row.candidate_id, null);
    assert.ok(!JSON.stringify(row).includes('test-key'));
    const unknown = await ledger.reserve(provider, otherMonth, 4, 'q', { subjectId: '00000000-0000-4000-8000-000000000000' });
    assert.ok(unknown, 'nieznany uuid nie blokuje rezerwacji (zapis bez powiązania)');
    assert.equal(usageMonth(NOW()), '2026-12');

    // Wspólny limit dzienny (SQL na prawdziwej bazie): liczą się wszystkie dzisiejsze rezerwacje, także z innych ścieżek.
    const today = Number((await pool.query(`SELECT coalesce(sum(units), 0) AS n FROM search_usage WHERE provider = 'brave' AND occurred_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`)).rows[0].n);
    const daily = new PgSearchUsageLedger(pool, { dailyLimit: today + 2 });
    assert.ok(await daily.reserve(provider, otherMonth, 900, 'd1', {}));
    assert.ok(await daily.reserve(provider, otherMonth, 900, 'd2', {}));
    assert.equal(await daily.reserve(provider, otherMonth, 900, 'd3', {}), null, 'daily cap reached: no reservation');
  } finally {
    await pool.query(`DELETE FROM search_usage WHERE usage_month = ANY($1)`, [[month, otherMonth]]).catch(() => undefined);
    await pool.end();
  }
});

test('wspólny limit dzienny: po jego osiągnięciu zero żądań HTTP także w nowej partii (inna ścieżka, ten sam licznik)', async () => {
  const ledger = new InMemorySearchUsageLedger({ dailyLimit: 2 });
  let calls = 0;
  const counting = (async () => { calls += 1; return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 }); }) as unknown as typeof fetch;
  const enrichment = brave(ledger, counting, 900);
  await enrichment.beginBatch();
  await enrichment.search('a', 5);
  await enrichment.search('b', 5);
  await assert.rejects(enrichment.search('c', 5), SearchHaltedError);
  const discovery = brave(ledger, counting, 900);
  await discovery.beginBatch();
  await assert.rejects(discovery.search('d', 5), SearchHaltedError);
  assert.equal(calls, 2);
});
