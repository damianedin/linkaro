// Próbny przebieg kolejki na KOPII bazy (nigdy produkcja): QUEUE_TRIAL_DATABASE_URL musi wskazywać mala_test_*.
// Uruchomienie w kontenerze z dostępem do internetu; wynik: ile firm przeniesiono i dlaczego pozostałe pominięto.
import pg from 'pg';
import { runQueueBatch } from '../dist-test/enrichment/queue-runner.js';
import { readFileSync } from 'node:fs';
import { checkMxRecords, prepareSearch } from '../dist-test/enrichment/runner.js';
import { BraveSearchProvider } from '../dist-test/enrichment/brave-search.js';
import { PoliteFetcher } from '../dist-test/enrichment/fetcher.js';
import { OpenStreetMapLookup } from '../dist-test/enrichment/osm-source.js';

const url = process.env.QUEUE_TRIAL_DATABASE_URL;
const pool = new pg.Pool({ connectionString: url, max: 4 });
const db = (await pool.query('SELECT current_database() AS db')).rows[0].db;
if (!db.startsWith('mala_test')) throw new Error(`Odmowa: ${db} nie jest kopią testową`);

const batch = Number(process.env.QUEUE_TRIAL_BATCH ?? '3');
// Opcjonalnie Brave: klucz tylko z pliku sekretu zamontowanego tylko do odczytu (nigdy w zmiennych ani logach).
const keyFile = process.env.BRAVE_KEY_FILE;
const search = keyFile
  ? await prepareSearch(new BraveSearchProvider({ apiKey: readFileSync(keyFile, 'utf8').trim(), monthlyLimit: 10 }))
  : null;
console.log('wyszukiwarka:', search ? search.code : 'brak');
const summary = await runQueueBatch(
  { pool, fetcher: new PoliteFetcher(), search, checkMx: checkMxRecords, osm: new OpenStreetMapLookup() },
  batch,
);
console.log('db', db, 'summary', JSON.stringify(summary));
const rows = await pool.query(
  `SELECT name, city, enrichment_status, enrichment_attempts, enrichment_last_error
     FROM companies_awaiting_contact WHERE enrichment_attempts > 0 ORDER BY updated_at DESC LIMIT $1`,
  [batch],
);
for (const row of rows.rows) console.log(JSON.stringify(row));
const moved = await pool.query(
  `SELECT c.name, c.email, c.website FROM activity_log a JOIN companies c ON c.id = a.entity_id
    WHERE a.action = 'queue_company_promoted' LIMIT 5`,
).catch(() => ({ rows: [] }));
for (const row of moved.rows) console.log('PRZENIESIONO', JSON.stringify(row));
await pool.end();
