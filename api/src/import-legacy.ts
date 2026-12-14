/**
 * Jednorazowy, idempotentny import bazy historycznej (source `legacy_base`).
 * Użycie: node dist/import-legacy.js <ścieżka-do-json> [--dry-run]
 *
 * - Plik JSON jest tylko czytany; nic w nim nie jest zmieniane.
 * - Wszystkie rekordy trafiają do companies ze status=pending i verification_status=needs_review.
 * - Zachowywane: oryginalne ID (source_ref), data dodania (acquired_at), e-mail (email_raw), miasto (city), telefon (phone).
 * - Idempotencja: ON CONFLICT (source_code, source_ref) DO NOTHING.
 * - Duplikaty są tylko zgłaszane (duplicate_candidates); nic nie jest scalane ani usuwane.
 * - Cały import działa w jednej transakcji; błąd lub --dry-run cofa wszystko.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { insertCompany } from './companies.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { normalizePostcode } from './normalize.js';

const SOURCE_CODE = 'legacy_base';
const SOURCE_LABEL = 'Baza historyczna (mala-baza-firm-kopia.json)';
const EXPECTED_RECORDS = 76;

const legacyRecord = z.object({
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200),
  email: z.string().optional(),
  phone: z.string().optional(),
  www: z.string().optional(),
  city: z.string().optional(),
  added: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
const legacyFile = z.array(legacyRecord).length(EXPECTED_RECORDS);

/** Kod pocztowy UK w tekście miasta (np. „Leeds LS1 4AP”). Tylko pełny wzorzec; bez zgadywania. */
const UK_POSTCODE = /\b([A-Z]{1,2}[0-9][A-Z0-9]?)\s*([0-9][A-Z]{2})\b/i;

function blankToNull(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

function postcodeFromCity(city: string | null): string | null {
  const match = city ? UK_POSTCODE.exec(city) : null;
  return match ? normalizePostcode(`${match[1]}${match[2]}`).postcode : null;
}

interface ImportSummary {
  received: number;
  created: number;
  existing: number;
  duplicate_candidates_created: number;
  file_sha256: string;
  dry_run: boolean;
}

async function run(): Promise<void> {
  const filePath = process.argv[2];
  if (!filePath) throw new Error('Podaj ścieżkę do pliku JSON jako pierwszy argument');
  const dryRun = process.argv.includes('--dry-run');

  const raw = await readFile(filePath);
  const fileSha256 = createHash('sha256').update(raw).digest('hex');
  const parsed = legacyFile.safeParse(JSON.parse(raw.toString('utf8')));
  if (!parsed.success) {
    throw new Error(`Plik nie przechodzi walidacji (oczekiwano ${EXPECTED_RECORDS} rekordów): ${parsed.error.message}`);
  }
  const records = parsed.data;
  if (new Set(records.map((r) => r.id)).size !== records.length) {
    throw new Error('Zduplikowane ID w pliku źródłowym');
  }

  const pool = createPool(loadConfig());
  const client = await pool.connect();
  const summary: ImportSummary = {
    received: records.length,
    created: 0,
    existing: 0,
    duplicate_candidates_created: 0,
    file_sha256: fileSha256,
    dry_run: dryRun,
  };
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO sources (code, label) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING', [
      SOURCE_CODE,
      SOURCE_LABEL,
    ]);

    for (const record of records) {
      const city = blankToNull(record.city);
      const result = await insertCompany(client, {
        sourceCode: SOURCE_CODE,
        sourceRef: record.id,
        name: record.name,
        emailRaw: blankToNull(record.email),
        phone: blankToNull(record.phone),
        website: blankToNull(record.www),
        postcodeRaw: postcodeFromCity(city),
        city,
        acquiredAt: record.added,
        verificationStatus: 'needs_review',
      });
      if (result.inserted) {
        summary.created += 1;
        summary.duplicate_candidates_created += result.duplicateCandidatesCreated;
      } else {
        summary.existing += 1;
      }
    }

    await client.query(
      `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('import', 'import_legacy_base', NULL, $1)`,
      [JSON.stringify(summary)],
    );
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'nieznany błąd';
  process.stderr.write(`Import przerwany, transakcja cofnięta: ${message}\n`);
  process.exitCode = 1;
});
