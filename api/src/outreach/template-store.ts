import type pg from 'pg';
import { templateFingerprint } from './email-template.js';
import type { TemplateContent } from './template-content.js';

/**
 * Magazyn wersji szablonu. Zasady:
 * - wersje (outreach_template_versions) są niezmienne: tylko INSERT (wymusza trigger w migracji 010);
 * - aktywna wersja to ostatni wiersz outreach_template_activations (też tylko INSERT);
 * - każdy zapis i aktywacja działa w transakcji z blokadą doradczą, więc równoległe zapisy są szeregowane;
 * - zapis wymaga bazowego numeru wersji (głowy historii); niezgodność daje konflikt (409), a nie nadpisanie;
 * - zapis NIGDY nie aktywuje wersji: aktywacja to osobna, jawna decyzja administratora;
 * - pierwsza wersja powstaje wyłącznie przez seedInitialTemplate (kontrolowany skrypt, nie endpoint API).
 */

/** Osobny klucz od blokady migracji (20261206). */
export const TEMPLATE_LOCK_KEY = 20261207;

export const ACTOR_ADMIN = 'admin';
export const ACTOR_SEED = 'seed';

/** Brak tabel wersji szablonu (migracja 010 jeszcze nie zastosowana): kod PostgreSQL 42P01 undefined_table. */
export function isTemplateStorageMissing(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '42P01';
}

const EMPTY_STATE: TemplateState = { headVersionNo: 0, head: null, active: null, activatedBy: null, activatedAt: null, versions: [] };

export interface TemplateVersion {
  versionNo: number;
  content: TemplateContent;
  templateHash: string;
  createdBy: string;
  createdAt: Date;
}

export interface TemplateVersionSummary {
  versionNo: number;
  createdBy: string;
  createdAt: Date;
  templateHash: string;
  isActive: boolean;
}

export interface TemplateState {
  /** Numer najnowszej wersji (0 = brak wersji). Bazowy numer dla kolejnego zapisu. */
  headVersionNo: number;
  /** Najnowsza wersja (punkt startowy edycji). */
  head: TemplateVersion | null;
  active: TemplateVersion | null;
  activatedBy: string | null;
  activatedAt: Date | null;
  versions: TemplateVersionSummary[];
}

export class TemplateConflictError extends Error {
  constructor(readonly code: 'VERSION_CONFLICT' | 'ACTIVE_CONFLICT' | 'ALREADY_ACTIVE', readonly currentVersionNo: number) {
    super(code);
  }
}

export class TemplateVersionNotFoundError extends Error {}

export class TemplateAlreadySeededError extends Error {}

type Db = Pick<pg.Pool, 'query'>;

interface VersionRow {
  version_no: number;
  subject: string;
  greeting: string;
  intro: string;
  benefits_lead: string;
  benefits: unknown;
  closing: string;
  cta_label: string;
  sign_off: string;
  template_hash: string;
  created_by: string;
  created_at: Date;
}

/** Zapis z bazy jest już zweryfikowany przez CHECK-i migracji; odczyt historii nie waliduje ponownie. */
function rowToVersion(row: VersionRow): TemplateVersion {
  return {
    versionNo: row.version_no,
    content: {
      subject: row.subject,
      greeting: row.greeting,
      intro: row.intro,
      benefitsLead: row.benefits_lead,
      benefits: row.benefits as string[],
      closing: row.closing,
      ctaLabel: row.cta_label,
      signOff: row.sign_off,
    },
    templateHash: row.template_hash,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

const VERSION_COLUMNS = ['version_no', 'subject', 'greeting', 'intro', 'benefits_lead', 'benefits', 'closing', 'cta_label', 'sign_off', 'template_hash', 'created_by', 'created_at'];
const VERSION_SELECT = VERSION_COLUMNS.map((column) => `v.${column}`).join(', ');

/** Odczyt bez zapisów (GET nigdy nie tworzy wersji). */
export async function readTemplateState(db: Db): Promise<TemplateState> {
  try {
    return await queryTemplateState(db);
  } catch (error) {
    if (isTemplateStorageMissing(error)) return EMPTY_STATE;
    throw error;
  }
}

async function queryTemplateState(db: Db): Promise<TemplateState> {
  const headRow = await db.query<VersionRow>(`SELECT ${VERSION_SELECT} FROM outreach_template_versions v ORDER BY v.version_no DESC LIMIT 1`);
  const activeRow = await db.query<VersionRow & { activated_by: string; activated_at: Date }>(
    `SELECT ${VERSION_SELECT}, a.activated_by, a.activated_at
       FROM outreach_template_activations a
       JOIN outreach_template_versions v ON v.id = a.version_id
      ORDER BY a.id DESC
      LIMIT 1`,
  );
  const versions = await db.query<{ version_no: number; created_by: string; created_at: Date; template_hash: string; is_active: boolean }>(
    `SELECT v.version_no, v.created_by, v.created_at, v.template_hash,
            (v.version_no = (
               SELECT v2.version_no FROM outreach_template_activations a2
                 JOIN outreach_template_versions v2 ON v2.id = a2.version_id
                ORDER BY a2.id DESC LIMIT 1)) AS is_active
       FROM outreach_template_versions v
      ORDER BY v.version_no DESC
      LIMIT 50`,
  );
  const activeLatest = activeRow.rows[0];
  const headLatest = headRow.rows[0];
  return {
    headVersionNo: headLatest?.version_no ?? 0,
    head: headLatest ? rowToVersion(headLatest) : null,
    active: activeLatest ? rowToVersion(activeLatest) : null,
    activatedBy: activeLatest?.activated_by ?? null,
    activatedAt: activeLatest?.activated_at ?? null,
    versions: versions.rows.map((row) => ({
      versionNo: row.version_no,
      createdBy: row.created_by,
      createdAt: row.created_at,
      templateHash: row.template_hash,
      isActive: row.is_active,
    })),
  };
}

export async function readActiveTemplate(db: Db): Promise<TemplateVersion | null> {
  try {
    const result = await db.query<VersionRow>(
      `SELECT ${VERSION_SELECT}
         FROM outreach_template_activations a
         JOIN outreach_template_versions v ON v.id = a.version_id
        ORDER BY a.id DESC
        LIMIT 1`,
    );
    return result.rows[0] ? rowToVersion(result.rows[0]) : null;
  } catch (error) {
    if (isTemplateStorageMissing(error)) return null;
    throw error;
  }
}

/** Wykonuje fn w transakcji z blokadą doradczą; blokada zwalniana przy COMMIT/ROLLBACK. */
async function withTemplateLock<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [TEMPLATE_LOCK_KEY]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function headVersionNo(client: pg.PoolClient): Promise<number> {
  const result = await client.query<{ head: number }>(`SELECT COALESCE(MAX(version_no), 0)::int AS head FROM outreach_template_versions`);
  return result.rows[0]?.head ?? 0;
}

async function activeVersionNo(client: pg.PoolClient): Promise<number> {
  const result = await client.query<{ version_no: number }>(
    `SELECT v.version_no
       FROM outreach_template_activations a
       JOIN outreach_template_versions v ON v.id = a.version_id
      ORDER BY a.id DESC
      LIMIT 1`,
  );
  return result.rows[0]?.version_no ?? 0;
}

async function insertVersion(
  client: pg.PoolClient,
  versionNo: number,
  content: TemplateContent,
  actor: string,
): Promise<{ versionNo: number; templateHash: string }> {
  const templateHash = templateFingerprint(content);
  await client.query(
    `INSERT INTO outreach_template_versions
       (version_no, subject, greeting, intro, benefits_lead, benefits, closing, cta_label, sign_off, template_hash, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)`,
    [
      versionNo,
      content.subject,
      content.greeting,
      content.intro,
      content.benefitsLead,
      JSON.stringify(content.benefits),
      content.closing,
      content.ctaLabel,
      content.signOff,
      templateHash,
      actor,
    ],
  );
  return { versionNo, templateHash };
}

async function audit(client: pg.PoolClient, action: string, details: Record<string, unknown>, actor: string): Promise<void> {
  await client.query(`INSERT INTO activity_log (actor, action, entity_id, details) VALUES ($1, $2, NULL, $3)`, [
    actor,
    action,
    JSON.stringify(details),
  ]);
}

/** Zapisuje nową wersję roboczą jako kolejny numer. Nie aktywuje. Wymaga zgodności z głową historii. */
export async function saveTemplateVersion(
  pool: pg.Pool,
  input: { baseVersionNo: number; content: TemplateContent; actor: string },
): Promise<TemplateVersionSummary> {
  return withTemplateLock(pool, async (client) => {
    const head = await headVersionNo(client);
    if (input.baseVersionNo !== head) throw new TemplateConflictError('VERSION_CONFLICT', head);
    const saved = await insertVersion(client, head + 1, input.content, input.actor);
    await audit(client, 'outreach_template_version_saved', { version_no: saved.versionNo, template_hash: saved.templateHash }, input.actor);
    return {
      versionNo: saved.versionNo,
      createdBy: input.actor,
      createdAt: new Date(),
      templateHash: saved.templateHash,
      isActive: false,
    };
  });
}

/** Aktywuje istniejącą wersję (ręczne zatwierdzenie). Wymaga, by aktywna wersja była tą, którą widział administrator. */
export async function activateTemplateVersion(
  pool: pg.Pool,
  input: { versionNo: number; expectedActiveVersionNo: number; actor: string },
): Promise<{ activeVersionNo: number }> {
  return withTemplateLock(pool, async (client) => {
    const current = await activeVersionNo(client);
    if (current !== input.expectedActiveVersionNo) throw new TemplateConflictError('ACTIVE_CONFLICT', current);
    if (input.versionNo === current) throw new TemplateConflictError('ALREADY_ACTIVE', current);
    const target = await client.query<{ id: string }>(`SELECT id FROM outreach_template_versions WHERE version_no = $1`, [input.versionNo]);
    const versionId = target.rows[0]?.id;
    if (!versionId) throw new TemplateVersionNotFoundError(`Brak wersji ${input.versionNo}`);
    await client.query(`INSERT INTO outreach_template_activations (version_id, activated_by) VALUES ($1, $2)`, [versionId, input.actor]);
    await audit(client, 'outreach_template_activated', { version_no: input.versionNo, previous_version_no: current }, input.actor);
    return { activeVersionNo: input.versionNo };
  });
}

/**
 * Tworzy wersję 1 i aktywuje ją. Dozwolone wyłącznie gdy historia jest pusta. Wywoływane tylko przez
 * kontrolowany skrypt (seed-template-cli), nigdy przez endpoint HTTP.
 */
export async function seedInitialTemplate(pool: pg.Pool, input: { content: TemplateContent; actor: string }): Promise<TemplateVersion> {
  return withTemplateLock(pool, async (client) => {
    if ((await headVersionNo(client)) > 0) throw new TemplateAlreadySeededError('Historia szablonu już istnieje; seed nie został wykonany');
    const saved = await insertVersion(client, 1, input.content, input.actor);
    const target = await client.query<{ id: string }>(`SELECT id FROM outreach_template_versions WHERE version_no = $1`, [saved.versionNo]);
    await client.query(`INSERT INTO outreach_template_activations (version_id, activated_by) VALUES ($1, $2)`, [target.rows[0]!.id, input.actor]);
    await audit(client, 'outreach_template_seeded', { version_no: saved.versionNo, template_hash: saved.templateHash }, input.actor);
    return {
      versionNo: saved.versionNo,
      content: input.content,
      templateHash: saved.templateHash,
      createdBy: input.actor,
      createdAt: new Date(),
    };
  });
}
