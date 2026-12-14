// Seed pierwszej wersji szablonu (aktywnej) w wskazanej bazie. Użycie (kontener na sieci wewnętrznej):
//   DB_NAME=mala_test_send node scripts/seed-template-db.mjs
// Hasło bazy z /run/secrets/postgres_password; nic nie jest wypisywane poza wynikiem.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { DEFAULT_TEMPLATE_CONTENT } from '../dist-test/outreach/template-content.js';
import { ACTOR_SEED, seedInitialTemplate, TemplateAlreadySeededError } from '../dist-test/outreach/template-store.js';

const dbName = process.env.DB_NAME;
if (!dbName || !/^mala_[a-z0-9_]+$/.test(dbName)) throw new Error('DB_NAME wymagane');
const pool = new pg.Pool({
  host: process.env.DB_HOST ?? 'postgres',
  user: 'mala_owner',
  database: dbName,
  password: readFileSync('/run/secrets/postgres_password', 'utf8').trim(),
});
try {
  const version = await seedInitialTemplate(pool, { content: DEFAULT_TEMPLATE_CONTENT, actor: ACTOR_SEED });
  console.log(`seeded version ${version.versionNo} in ${dbName}`);
} catch (error) {
  if (error instanceof TemplateAlreadySeededError) console.log(`already seeded in ${dbName}`);
  else throw error;
} finally {
  await pool.end();
}
