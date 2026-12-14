/** Tylko dla testów integracyjnych: review PASS i zgoda na aktualną treść obu typów wiadomości. */
import type pg from 'pg';
import { currentMessage, MESSAGE_TYPES } from './message-content.js';
import { loadMessageSettings } from './message-preview.js';

export async function approveMessages(pool: pg.Pool, companyId: string): Promise<void> {
  for (const type of MESSAGE_TYPES) {
    const message = (await currentMessage(pool, type, loadMessageSettings({})))!;
    await pool.query(
      `INSERT INTO outreach_message_reviews (message_type, content_hash, message_ref, subject, body_text, result, reviewed_by)
       VALUES ($1, $2, $3, $4, $5, 'PASS', 'test')`,
      [type, message.contentHash, message.messageRef, message.subject, message.text],
    );
    await pool.query(
      `INSERT INTO outreach_contact_approvals (company_id, email_norm, recipient_name, approved_by, message_type, message_ref, content_hash)
       SELECT id, lower(email), name, 'test', $2, $3, $4 FROM companies WHERE id = $1`,
      [companyId, type, message.messageRef, message.contentHash],
    );
  }
}
