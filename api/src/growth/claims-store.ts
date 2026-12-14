import type pg from 'pg';
import {
  ClaimError,
  assertTransition,
  checkCode,
  claimantMatchesOfficer,
  emailMatchesDomain,
  issueCode,
  validateOwnerUpdate,
  type ClaimMethod,
  type ClaimStatus,
} from './claims.js';

/**
 * Growth v2 / P6: zapis workflow „Claim your business” (tabele z migracji 021 – WSTRZYMANEJ na produkcji).
 * Każda operacja w jednej transakcji z blokadą wiersza zgłoszenia (SELECT … FOR UPDATE).
 * Kod weryfikacyjny jest zwracany tylko wywołującemu (do jednorazowej wysyłki – TODO); w bazie wyłącznie skrót.
 * Zatwierdzenie zgłoszenia i zastosowanie zmian właściciela wymagają człowieka (`decidedBy`).
 */

interface ClaimRow {
  id: string;
  company_id: string | null;
  claimant_name: string;
  claimant_email: string;
  method: ClaimMethod;
  status: ClaimStatus;
  code_hash: string | null;
  code_expires_at: Date | null;
  verify_attempts: number;
}

/** Pola firm aktualizowane z zatwierdzonych zmian właściciela; pozostałe pola zostają w business_claim_updates jako profil. */
const COMPANY_COLUMNS = { website: 'website', email: 'email', phone: 'phone' } as const;
const SYSTEM_ACTOR = /^(system|n8n|cron|worker|auto|bot)(:|$)/i;

async function inTransaction<T>(pool: pg.Pool, work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

async function lockClaim(db: pg.PoolClient, claimId: string): Promise<ClaimRow> {
  const row = (await db.query<ClaimRow>('SELECT * FROM business_claims WHERE id = $1 FOR UPDATE', [claimId])).rows[0];
  if (!row) throw new ClaimError('zgłoszenie nie istnieje');
  return row;
}

async function setStatus(db: pg.PoolClient, claim: ClaimRow, to: ClaimStatus, human: boolean, extra = '', params: unknown[] = []): Promise<void> {
  assertTransition(claim.status, to, { human });
  await db.query(`UPDATE business_claims SET status = $2, updated_at = now()${extra} WHERE id = $1`, [claim.id, to, ...params]);
}

function assertHuman(actor: string): void {
  if (!actor.trim() || SYSTEM_ACTOR.test(actor)) throw new ClaimError('decyzję podejmuje wyłącznie człowiek');
}

export async function submitClaim(pool: pg.Pool, input: { companyId: string; name: string; email: string; role?: string | null; method: ClaimMethod }): Promise<string> {
  return inTransaction(pool, async (db) => {
    const company = (await db.query<{ domain: string | null }>('SELECT domain FROM companies WHERE id = $1', [input.companyId])).rows[0];
    if (!company) throw new ClaimError('firma nie istnieje');
    if (input.method === 'email_domain' && !emailMatchesDomain(input.email, company.domain)) throw new ClaimError('adres e-mail spoza domeny firmy');
    const result = await db.query<{ id: string }>(
      `INSERT INTO business_claims (company_id, claimant_name, claimant_email, claimant_role, method) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [input.companyId, input.name.trim(), input.email.trim().toLowerCase(), input.role ?? null, input.method],
    );
    return result.rows[0]!.id;
  });
}

/** Wystawia kod (email_domain). Zwraca kod JAWNY wyłącznie do jednorazowej wysyłki – nie logować. */
export async function startEmailVerification(pool: pg.Pool, claimId: string, now: Date): Promise<{ code: string; expiresAt: Date }> {
  return inTransaction(pool, async (db) => {
    const claim = await lockClaim(db, claimId);
    if (claim.method !== 'email_domain') throw new ClaimError('kod tylko dla metody email_domain');
    const issued = issueCode(now);
    if (claim.status === 'verification_pending') {
      await db.query('UPDATE business_claims SET code_hash = $2, code_expires_at = $3, verify_attempts = 0, updated_at = now() WHERE id = $1', [claim.id, issued.codeHash, issued.expiresAt]);
    } else {
      await setStatus(db, claim, 'verification_pending', false, ', code_hash = $3, code_expires_at = $4, verify_attempts = 0', [issued.codeHash, issued.expiresAt]);
    }
    return { code: issued.code, expiresAt: issued.expiresAt };
  });
}

export async function verifyClaimCode(pool: pg.Pool, claimId: string, code: string, now: Date): Promise<ReturnType<typeof checkCode>> {
  return inTransaction(pool, async (db) => {
    const claim = await lockClaim(db, claimId);
    if (claim.status !== 'verification_pending') throw new ClaimError(`zgłoszenie w stanie ${claim.status}`);
    const result = checkCode({ code, codeHash: claim.code_hash, expiresAt: claim.code_expires_at, attempts: claim.verify_attempts, now });
    if (result === 'ok') await setStatus(db, claim, 'verified', false, ', code_hash = NULL, code_expires_at = NULL');
    else if (result === 'wrong') await db.query('UPDATE business_claims SET verify_attempts = verify_attempts + 1, updated_at = now() WHERE id = $1', [claim.id]);
    else if (result === 'expired') await setStatus(db, claim, 'expired', false, ', code_hash = NULL');
    return result;
  });
}

/** companies_house_officer: zgodność z aktywnym dyrektorem (lista z CH podana przez wywołującego). */
export async function verifyByOfficer(pool: pg.Pool, claimId: string, activeOfficers: readonly string[]): Promise<boolean> {
  return inTransaction(pool, async (db) => {
    const claim = await lockClaim(db, claimId);
    if (claim.method !== 'companies_house_officer') throw new ClaimError('metoda inna niż companies_house_officer');
    if (!claimantMatchesOfficer(claim.claimant_name, activeOfficers)) return false;
    await setStatus(db, claim, 'verified', false, `, evidence = evidence || jsonb_build_object('officer_match', true)`);
    return true;
  });
}

export async function decideClaim(pool: pg.Pool, claimId: string, decision: { approve: boolean; decidedBy: string; note?: string }): Promise<void> {
  assertHuman(decision.decidedBy);
  await inTransaction(pool, async (db) => {
    const claim = await lockClaim(db, claimId);
    await setStatus(db, claim, decision.approve ? 'approved' : 'rejected', true, ', decided_by = $3, decided_at = now(), decision_note = $4', [decision.decidedBy, decision.note ?? null]);
  });
}

export async function proposeOwnerUpdate(pool: pg.Pool, claimId: string, field: string, value: string): Promise<number> {
  const update = validateOwnerUpdate(field, value);
  return inTransaction(pool, async (db) => {
    const claim = await lockClaim(db, claimId);
    if (claim.status !== 'approved') throw new ClaimError('zmiany tylko po zatwierdzeniu zgłoszenia');
    const column = COMPANY_COLUMNS[update.field as keyof typeof COMPANY_COLUMNS];
    const old = column && claim.company_id
      ? (await db.query<{ v: string | null }>(`SELECT ${column} AS v FROM companies WHERE id = $1`, [claim.company_id])).rows[0]?.v ?? null
      : null;
    const result = await db.query<{ id: string }>(
      `INSERT INTO business_claim_updates (claim_id, field, old_value, new_value) VALUES ($1, $2, $3, $4) RETURNING id`,
      [claim.id, update.field, old, update.value],
    );
    return Number(result.rows[0]!.id);
  });
}

/** Człowiek zatwierdza oczekujące zmiany: website/email/phone trafiają do companies, reszta zostaje jako profil. */
export async function applyOwnerUpdates(pool: pg.Pool, claimId: string, decidedBy: string): Promise<{ applied: number; companyFields: string[] }> {
  assertHuman(decidedBy);
  return inTransaction(pool, async (db) => {
    const claim = await lockClaim(db, claimId);
    if (claim.status !== 'approved' || !claim.company_id) throw new ClaimError('brak zatwierdzonego zgłoszenia firmy');
    const pending = (await db.query<{ id: string; field: string; new_value: string }>(
      `SELECT id, field, new_value FROM business_claim_updates WHERE claim_id = $1 AND status = 'pending' ORDER BY id FOR UPDATE`, [claim.id],
    )).rows;
    const companyFields: string[] = [];
    for (const update of pending) {
      if (update.field === 'website') {
        const host = new URL(update.new_value).hostname.toLowerCase().replace(/^www\./, '');
        await db.query(
          `UPDATE companies SET website = $2, domain = $3, website_status = 'confirmed', website_source_url = 'claim:' || $4, website_retrieved_at = now(), updated_at = now() WHERE id = $1`,
          [claim.company_id, update.new_value, host, claim.id],
        );
        companyFields.push('website');
      } else if (update.field === 'email' || update.field === 'phone') {
        await db.query(`UPDATE companies SET ${COMPANY_COLUMNS[update.field]} = $2, updated_at = now() WHERE id = $1`, [claim.company_id, update.new_value]);
        companyFields.push(update.field);
      }
      await db.query(`UPDATE business_claim_updates SET status = 'applied', applied_at = now() WHERE id = $1`, [update.id]);
    }
    return { applied: pending.length, companyFields };
  });
}
