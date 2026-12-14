import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterCounts, filterThreads, groupThreads, type InboxRow } from './inbox-threads.js';

const row = (over: Partial<InboxRow>): InboxRow => ({
  id: over.id ?? 'm',
  kind: 'reply',
  company_id: 'c1',
  company_name: 'vornvex',
  from_email: 'a@vornvex.test',
  subject: 'Re: temat',
  snippet: 'treść',
  received_at: new Date('2026-12-10T10:00:00Z'),
  read_at: null,
  is_test: false,
  ...over,
});

test('wiadomości jednej firmy tworzą jeden wątek z licznikiem nieprzeczytanych', () => {
  const threads = groupThreads([
    row({ id: '1', received_at: new Date('2026-12-10T10:00:00Z') }),
    row({ id: '2', received_at: new Date('2026-12-11T10:00:00Z'), read_at: new Date() }),
  ]);
  assert.equal(threads.length, 1);
  assert.equal(threads[0]?.message_count, 2);
  assert.equal(threads[0]?.unread, 1);
  assert.equal(threads[0]?.last_at.toISOString(), '2026-12-11T10:00:00.000Z');
});

test('wątki są sortowane: najnowsza aktywność firmy na górze', () => {
  const threads = groupThreads([
    row({ id: 'old', company_id: 'c1', received_at: new Date('2026-12-01T10:00:00Z') }),
    row({ id: 'new', company_id: 'c2', company_name: 'Druga', received_at: new Date('2026-12-12T10:00:00Z') }),
  ]);
  assert.deepEqual(threads.map((t) => t.company_name), ['Druga', 'vornvex']);
});

test('nieprzypisana korespondencja nie zgaduje firmy: osobny wątek po adresie nadawcy', () => {
  const threads = groupThreads([
    row({ id: 'u1', company_id: null, company_name: null, from_email: 'ktos@obcy.test', kind: 'reply' }),
    row({ id: 'u2', company_id: null, company_name: null, from_email: 'ktos@obcy.test', kind: 'reply' }),
    row({ id: 'c', company_id: 'c1' }),
  ]);
  const unmatched = threads.filter((t) => t.unmatched);
  assert.equal(unmatched.length, 1);
  assert.equal(unmatched[0]?.key, 'unmatched:ktos@obcy.test');
  assert.equal(unmatched[0]?.message_count, 2);
  assert.equal(threads.length, 2);
});

test('filtr TEST pokazuje wyłącznie firmy testowe, nie zwykłe odpowiedzi', () => {
  const threads = groupThreads([
    row({ id: 'real', company_id: 'c1', is_test: false }),
    row({ id: 'test', company_id: 'c9', company_name: 'damian', is_test: true }),
  ]);
  const tests = filterThreads(threads, 'test');
  assert.deepEqual(tests.map((t) => t.company_name), ['damian']);
});

test('filtr BOUNCE / SYSTEM obejmuje zwroty i wypisy, a NIEPRZECZYTANE tylko wątki z nieprzeczytanymi', () => {
  const threads = groupThreads([
    row({ id: 'b', company_id: 'c2', company_name: 'Albyn', kind: 'bounce', read_at: new Date() }),
    row({ id: 'r', company_id: 'c3', company_name: 'Zwykła', kind: 'reply', read_at: null }),
  ]);
  assert.deepEqual(filterThreads(threads, 'system').map((t) => t.company_name), ['Albyn']);
  assert.deepEqual(filterThreads(threads, 'unread').map((t) => t.company_name), ['Zwykła']);
});

test('liczniki filtrów odpowiadają długości wyników każdego filtra', () => {
  const threads = groupThreads([
    row({ id: '1', company_id: 'c1' }),
    row({ id: '2', company_id: null, company_name: null, from_email: 'x@y.test' }),
    row({ id: '3', company_id: 'c5', company_name: 'damian', is_test: true }),
  ]);
  const counts = filterCounts(threads);
  assert.equal(counts.all, 3);
  assert.equal(counts.unmatched, 1);
  assert.equal(counts.test, 1);
  assert.equal(counts.unread, 3);
});
