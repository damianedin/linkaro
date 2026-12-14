import { test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { insertCompany, type CompanyInput } from './companies.js';

interface Call {
  sql: string;
  params: unknown[];
}

/** Klient z istniejącą firmą o e-mailu `existingName`; zapisuje wszystkie zapytania. */
function fakeClient(existingName: string | null): { client: pg.PoolClient; calls: Call[] } {
  const calls: Call[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('SELECT name FROM companies WHERE email')) {
        const rows = existingName === null ? [] : [{ name: existingName }];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('INSERT INTO companies')) return { rows: [{ id: 'new-company' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  return { client: client as unknown as pg.PoolClient, calls };
}

const INPUT: CompanyInput = {
  sourceCode: 'manual',
  sourceRef: 'ref-1',
  name: 'corbren Ltd',
  emailRaw: 'info@corbren.fictional',
  postcodeRaw: 'EH1 1AA',
};

test('pewny duplikat (ten sam e-mail i podobna nazwa) nie wstawia firmy', async () => {
  const { client, calls } = fakeClient('CORBREN LIMITED');
  const result = await insertCompany(client, INPUT);

  assert.equal(result.inserted, false);
  assert.equal(result.skipped, 'duplicate');
  assert.equal(calls.some((c) => c.sql.includes('INSERT INTO companies')), false);
});

test('ten sam e-mail przy innej nazwie nie blokuje wstawienia (tylko sygnał do sprawdzenia)', async () => {
  const { client, calls } = fakeClient('Zupełnie Inna vornvex Sp');
  const result = await insertCompany(client, INPUT);

  assert.equal(result.inserted, true);
  assert.equal(calls.some((c) => c.sql.includes('INSERT INTO companies')), true);
});

test('blokada advisory jest zakładana przed sprawdzeniem duplikatu', async () => {
  const { client, calls } = fakeClient(null);
  await insertCompany(client, INPUT);

  const lockIndex = calls.findIndex((c) => c.sql.includes('pg_advisory_xact_lock'));
  const checkIndex = calls.findIndex((c) => c.sql.includes('SELECT name FROM companies WHERE email'));
  assert.ok(lockIndex >= 0, 'lock taken');
  assert.ok(lockIndex < checkIndex, 'lock before duplicate check');
});

test('vornvex bez e-maila i bez tożsamości (numer CH) nie jest wstawiana automatycznie', async () => {
  const { client, calls } = fakeClient(null);
  const result = await insertCompany(client, { ...INPUT, sourceCode: 'fixture', companyNumber: null, emailRaw: null });

  assert.equal(result.skipped, 'no_identity');
  assert.equal(calls.length, 0);
});
