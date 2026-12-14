import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { DEFAULT_TEMPLATE_CONTENT, type TemplateContent } from './template-content.js';
import {
  activateTemplateVersion,
  readActiveTemplate,
  readTemplateState,
  saveTemplateVersion,
  seedInitialTemplate,
  TemplateAlreadySeededError,
  TemplateConflictError,
  TemplateVersionNotFoundError,
} from './template-store.js';

/**
 * Testy integracyjne magazynu wersji. Uruchamiane TYLKO gdy ustawiono TEST_DATABASE_URL
 * i wskazuje on PUSTĄ bazę testową z zastosowanymi migracjami 001–008, 007 i 010 (nigdy baza produkcyjna).
 * Bez zmiennej testy są pomijane.
 */
const url = process.env.TEST_DATABASE_URL;
const skip = url ? false : 'Brak TEST_DATABASE_URL: pominięto testy integracyjne szablonu';

const changed = (fields: Partial<TemplateContent>): TemplateContent => ({ ...DEFAULT_TEMPLATE_CONTENT, ...fields });

let pool: pg.Pool;

before(async () => {
  if (!url) return;
  pool = new pg.Pool({ connectionString: url, max: 8 });
  const count = await pool.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM outreach_template_versions');
  if (count.rows[0]?.n !== '0') throw new Error('TEST_DATABASE_URL musi wskazywać pustą bazę testową (outreach_template_versions nie jest pusta)');
});

after(async () => {
  await pool?.end();
});

test('seed creates version 1 and activates it', { skip }, async () => {
  const seeded = await seedInitialTemplate(pool, { content: DEFAULT_TEMPLATE_CONTENT, actor: 'seed' });
  assert.equal(seeded.versionNo, 1);
  const active = await readActiveTemplate(pool);
  assert.equal(active?.versionNo, 1);
  assert.deepEqual(active?.content, DEFAULT_TEMPLATE_CONTENT);
});

test('a second seed is refused and changes nothing', { skip }, async () => {
  await assert.rejects(seedInitialTemplate(pool, { content: changed({ intro: 'Second seed' }), actor: 'seed' }), TemplateAlreadySeededError);
  const state = await readTemplateState(pool);
  assert.equal(state.headVersionNo, 1);
  assert.equal(state.versions.length, 1);
});

test('reading the state never writes', { skip }, async () => {
  const before = await pool.query<{ n: string }>(
    `SELECT ((SELECT COUNT(*) FROM outreach_template_versions) + (SELECT COUNT(*) FROM outreach_template_activations))::text AS n`,
  );
  await readTemplateState(pool);
  await readActiveTemplate(pool);
  const after = await pool.query<{ n: string }>(
    `SELECT ((SELECT COUNT(*) FROM outreach_template_versions) + (SELECT COUNT(*) FROM outreach_template_activations))::text AS n`,
  );
  assert.equal(after.rows[0]?.n, before.rows[0]?.n);
});

test('saving a draft creates the next version without activating it', { skip }, async () => {
  const saved = await saveTemplateVersion(pool, { baseVersionNo: 1, content: changed({ intro: 'Draft intro for version two.' }), actor: 'admin' });
  assert.equal(saved.versionNo, 2);
  assert.equal(saved.isActive, false);
  const active = await readActiveTemplate(pool);
  assert.equal(active?.versionNo, 1, 'the draft must not become active');
});

test('a save based on a stale head is refused with a conflict', { skip }, async () => {
  await assert.rejects(
    saveTemplateVersion(pool, { baseVersionNo: 1, content: changed({ intro: 'Stale edit.' }), actor: 'admin' }),
    (error: unknown) => error instanceof TemplateConflictError && error.code === 'VERSION_CONFLICT' && error.currentVersionNo === 2,
  );
});

test('concurrent saves from the same base: exactly one succeeds', { skip }, async () => {
  const results = await Promise.allSettled([
    saveTemplateVersion(pool, { baseVersionNo: 2, content: changed({ intro: 'Concurrent A.' }), actor: 'admin' }),
    saveTemplateVersion(pool, { baseVersionNo: 2, content: changed({ intro: 'Concurrent B.' }), actor: 'admin' }),
    saveTemplateVersion(pool, { baseVersionNo: 2, content: changed({ intro: 'Concurrent C.' }), actor: 'admin' }),
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  assert.equal(fulfilled.length, 1);
  const state = await readTemplateState(pool);
  assert.equal(state.headVersionNo, 3);
});

test('activation requires the active version the editor saw', { skip }, async () => {
  await assert.rejects(
    activateTemplateVersion(pool, { versionNo: 2, expectedActiveVersionNo: 0, actor: 'admin' }),
    (error: unknown) => error instanceof TemplateConflictError && error.code === 'ACTIVE_CONFLICT',
  );
  const result = await activateTemplateVersion(pool, { versionNo: 2, expectedActiveVersionNo: 1, actor: 'admin' });
  assert.equal(result.activeVersionNo, 2);
  assert.equal((await readActiveTemplate(pool))?.versionNo, 2);
});

test('activating the already active version is refused', { skip }, async () => {
  await assert.rejects(
    activateTemplateVersion(pool, { versionNo: 2, expectedActiveVersionNo: 2, actor: 'admin' }),
    (error: unknown) => error instanceof TemplateConflictError && error.code === 'ALREADY_ACTIVE',
  );
});

test('activating an unknown version is refused', { skip }, async () => {
  await assert.rejects(activateTemplateVersion(pool, { versionNo: 999, expectedActiveVersionNo: 2, actor: 'admin' }), TemplateVersionNotFoundError);
});

test('activation history keeps the previous activation (append-only pointer)', { skip }, async () => {
  await activateTemplateVersion(pool, { versionNo: 1, expectedActiveVersionNo: 2, actor: 'admin' });
  const rows = await pool.query<{ n: string }>('SELECT COUNT(*)::text AS n FROM outreach_template_activations');
  assert.equal(rows.rows[0]?.n, '3');
  assert.equal((await readActiveTemplate(pool))?.versionNo, 1);
});

test('stored versions cannot be updated, deleted or truncated', { skip }, async () => {
  await assert.rejects(pool.query(`UPDATE outreach_template_versions SET intro = 'changed' WHERE version_no = 1`), /tylko do dopisywania/);
  await assert.rejects(pool.query(`DELETE FROM outreach_template_versions WHERE version_no = 1`), /tylko do dopisywania/);
  // Zwykły TRUNCATE jest odrzucany przez klucz obcy; CASCADE trafia w trigger obu tabel.
  await assert.rejects(pool.query(`TRUNCATE outreach_template_versions`));
  await assert.rejects(pool.query(`TRUNCATE outreach_template_versions CASCADE`), /tylko do dopisywania/);
});

test('activation pointer cannot be updated, deleted or truncated', { skip }, async () => {
  await assert.rejects(pool.query(`UPDATE outreach_template_activations SET activated_by = 'x'`), /tylko do dopisywania/);
  await assert.rejects(pool.query(`DELETE FROM outreach_template_activations`), /tylko do dopisywania/);
  await assert.rejects(pool.query(`TRUNCATE outreach_template_activations`), /tylko do dopisywania/);
});
