import type pg from 'pg';
import type { EmailFinding } from '../enrichment/email-fallback.js';

/** Zapisuje propozycję e-maila do przeglądu. Idempotentnie po kandydacie (jeden wpis na kandydata). */
export async function createEmailReview(db: pg.Pool | pg.PoolClient, candidateId: string, finding: EmailFinding): Promise<void> {
  await db.query(
    `INSERT INTO email_review (candidate_id, email, source_url, mx_status)
     VALUES ($1, $2, $3, 'ok')
     ON CONFLICT (candidate_id) DO NOTHING`,
    [candidateId, finding.email.toLowerCase(), finding.sourceUrl],
  );
}
