import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { csvSourceRef, detectSeparator, mapHeader, parseCompaniesCsv, runCsvImport, splitCsv } from './csv-import.js';

test('mapHeader rozpoznaje polskie i angielskie nagłówki', () => {
  assert.equal(mapHeader('Nazwa firmy'), 'name');
  assert.equal(mapHeader('E-mail'), 'email');
  assert.equal(mapHeader('Kod pocztowy'), 'postcode');
  assert.equal(mapHeader('Branża'), 'industry');
  assert.equal(mapHeader('CRN'), 'company_number');
  assert.equal(mapHeader('cokolwiek'), null);
});

test('splitCsv obsługuje cudzysłowy, średniki i nowe linie w polu', () => {
  assert.equal(detectSeparator('nazwa;email;miasto'), ';');
  const rows = splitCsv('a;"b; ""c"""\r\n"x\ny";z\n', ';');
  assert.deepEqual(rows, [['a', 'b; "c"'], ['x\ny', 'z']]);
});

test('parseCompaniesCsv waliduje wiersze, BOM i duplikaty w pliku', () => {
  const csv = '﻿name,email,website,company_number\nAcme Ltd,info@talbren.fictional,talbren.fictional,SC900001\n,user7@rosbren.fictional,,\nAcme Two,info@talbren.fictional,,\nBad Mail,nie-mail,,\n';
  const parsed = parseCompaniesCsv(csv);
  assert.equal(parsed.error, null);
  assert.equal(parsed.rows.length, 4);
  assert.ok(parsed.rows[0]!.body);
  assert.equal(parsed.rows[1]!.body, null);
  assert.match(parsed.rows[2]!.errors.join(), /wierszu 2/);
  assert.equal(parsed.rows[3]!.body, null);
});

test('parseCompaniesCsv prosi o wskazanie kolumny z nazwą, gdy nie ma jej w nagłówku', () => {
  const parsed = parseCompaniesCsv('Kolumna X,mail\nAlfa,user8@dunbren.fictional\n');
  assert.equal(parsed.needsMapping, true);
  assert.deepEqual(parsed.headers, ['Kolumna X', 'mail']);
  assert.equal(parsed.rows.length, 0);
  assert.equal(parsed.error, null);
  assert.equal(parseCompaniesCsv('Firma,mail\nAlfa,user8@dunbren.fictional\n').needsMapping, false);
});

test('ręczne dopasowanie kolumn nadpisuje automatyczne i obsługuje dowolne nagłówki', () => {
  const csv = 'Kolumna X;Skrzynka;Miasto Główne\nAlfa Ltd;user8@dunbren.fictional;Glasgow\n';
  const parsed = parseCompaniesCsv(csv, { name: 0, email: 1, city: 2 });
  assert.equal(parsed.needsMapping, false);
  assert.equal(parsed.rows[0]!.body?.name, 'Alfa Ltd');
  assert.equal(parsed.rows[0]!.body?.email, 'user8@dunbren.fictional');
  assert.equal(parsed.rows[0]!.body?.city, 'Glasgow');
  assert.deepEqual(parsed.unknownHeaders, []);
});

test('parseCompaniesCsv odrzuca plik z przekroczonym limitem wierszy', () => {
  const many = 'name\n' + Array.from({ length: 501 }, (_, i) => `vornvex ${i}`).join('\n');
  assert.match(parseCompaniesCsv(many).error ?? '', /limit 500/);
});

test('csvSourceRef jest stały dla tych samych danych', () => {
  const body = parseCompaniesCsv('name,email\nAcme,user9@talbren.fictional\n').rows[0]!.body!;
  assert.equal(csvSourceRef(body), csvSourceRef({ ...body }));
  assert.match(csvSourceRef(body), /^csv-[0-9a-f]{32}$/);
});

function fakeClient(dupRows: Array<Record<string, unknown>> = []) {
  const calls: string[] = [];
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes('upper(company_number)')) return { rows: dupRows, rowCount: dupRows.length };
      if (sql.includes('INSERT INTO')) return { rows: [{ id: 'new' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as pg.PoolClient;
  return { client, calls };
}

test('podgląd niczego nie zapisuje, zapis używa SAVEPOINT', async () => {
  const parsed = parseCompaniesCsv('name,email\nAcme,user9@talbren.fictional\nNoMail Ltd,\n');
  const preview = fakeClient();
  const p = await runCsvImport(preview.client, parsed, { commit: false, includePossible: false });
  assert.deepEqual([p.counts.new, p.saved], [2, 0]);
  assert.ok(!preview.calls.some((sql) => sql.includes('INSERT')));
  const commit = fakeClient();
  const c = await runCsvImport(commit.client, parsed, { commit: true, includePossible: false });
  assert.equal(c.saved, 2);
  assert.ok(commit.calls.some((sql) => sql.includes('SAVEPOINT csv_row')));
  assert.ok(!commit.calls.some((sql) => sql.includes('INSERT INTO companies_awaiting_contact')), 'bez kolejki');
});

test('pewny duplikat nie jest zapisywany', async () => {
  const parsed = parseCompaniesCsv('name,company_number,email\nClean Scotland Ltd,SC900001,user10@corbren.fictional\n');
  const existing = { id: 'e', name: 'ZANBREN LTD', city: null, company_number: 'SC900001', email: null, website: null, source_code: 'companies_house', status: 'pending', domain: null, postcode: null };
  const { client, calls } = fakeClient([existing]);
  const r = await runCsvImport(client, parsed, { commit: true, includePossible: true });
  assert.equal(r.counts.blocked, 1);
  assert.equal(r.saved, 0);
  assert.ok(!calls.some((sql) => sql.includes('INSERT')));
});

test('kolumna Strona FB jest rozpoznawana i zapisywana kanonicznie; zły adres to błąd wiersza', () => {
  assert.equal(mapHeader('Strona FB'), 'facebook');
  assert.equal(mapHeader('Facebook URL'), 'facebook');
  assert.equal(mapHeader('fb'), 'facebook');
  assert.equal(mapHeader('Strona'), 'website');
  const parsed = parseCompaniesCsv('Nazwa;E-mail;Strona FB\nAcme;user9@talbren.fictional;m.facebook.com/acme?ref=x\nBeta;user11@kelbren.fictional;https://www.facebook.com/sharer.php?u=x\n');
  assert.equal(parsed.rows[0]!.body?.facebook, 'm.facebook.com/acme?ref=x');
  assert.equal(parsed.rows[1]!.body, null);
  assert.match(parsed.rows[1]!.errors.join(), /Strona FB/);
});

function fbClient(existingFacebook: string | null, sourceCode = 'legacy') {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const existing = { id: 'e1', name: 'VEXAN DECOR', city: null, company_number: null, email: 'owner@example.com', website: null, source_code: sourceCode, status: 'approved', domain: 'gmail.com', postcode: null };
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('SELECT facebook_url, source_code')) return { rows: [{ facebook_url: existingFacebook, source_code: sourceCode }], rowCount: 1 };
      if (sql.includes('lower(email)') || sql.includes('upper(company_number)') || sql.includes('FROM companies c')) return { rows: [existing], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  } as unknown as pg.PoolClient;
  return { client, calls };
}

test('vornvex już w bazie: plik uzupełnia pustą Stronę FB, nie nadpisuje istniejącej', async () => {
  const parsed = parseCompaniesCsv('name,email,facebook\nVEXAN DECOR,owner@example.com,facebook.com/vexandecor\n');
  const preview = fbClient(null);
  const p = await runCsvImport(preview.client, parsed, { commit: false, includePossible: false });
  assert.equal(p.counts.blocked, 1);
  assert.equal(p.facebook_filled, 1);
  assert.ok(!preview.calls.some((c) => c.sql.startsWith('UPDATE')));

  const commit = fbClient(null);
  const c = await runCsvImport(commit.client, parsed, { commit: true, includePossible: false });
  assert.equal(c.facebook_filled, 1);
  const update = commit.calls.find((call) => call.sql.startsWith('UPDATE companies SET facebook_url'));
  assert.ok(update);
  assert.deepEqual(update.params, ['e1', 'https://www.facebook.com/vexandecor']);
  assert.match(update.sql, /facebook_url IS NULL/);

  const kept = fbClient('https://www.facebook.com/other');
  const k = await runCsvImport(kept.client, parsed, { commit: true, includePossible: false });
  assert.equal(k.facebook_filled, 0);
  assert.ok(!kept.calls.some((call) => call.sql.startsWith('UPDATE')));
});
