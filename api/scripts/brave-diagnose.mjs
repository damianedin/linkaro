// Diagnostyka: jakie adresy zwraca Brave dla firm z kolejki (KOPIA bazy). Klucz tylko z pliku sekretu; nie jest drukowany.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { BraveSearchProvider } from '../dist-test/enrichment/brave-search.js';
import { buildSearchQuery, rankSearchUrls } from '../dist-test/enrichment/search-query.js';

const pool = new pg.Pool({ connectionString: process.env.QUEUE_TRIAL_DATABASE_URL, max: 2 });
const db = (await pool.query('SELECT current_database() AS db')).rows[0].db;
if (!db.startsWith('mala_test')) throw new Error(`Odmowa: ${db} nie jest kopią testową`);

const brave = new BraveSearchProvider({ apiKey: readFileSync(process.env.BRAVE_KEY_FILE, 'utf8').trim(), monthlyLimit: 10 });
await brave.beginBatch();
const rows = (await pool.query(
  `SELECT id, name, city, postcode, company_number FROM companies_awaiting_contact
    WHERE name IN ('MK FIRE PROTECTION ENGINEERS LTD', 'ART-B LIMITED', 'APTMS ELECTRICAL LIMITED')`,
)).rows;
for (const company of rows) {
  const query = buildSearchQuery({ ...company, website: null, domain: null, email: null, enrichment_attempts: 0 });
  try {
    const links = await brave.search(query.text, 5, { excludeDomains: query.excludeDomains });
    console.log(JSON.stringify({ name: company.name, query: query.text, raw: links, ranked: rankSearchUrls(links, company) }));
  } catch (error) {
    console.log(JSON.stringify({ name: company.name, query: query.text, error: error.message, halted: brave.halted }));
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));
}
await pool.end();
