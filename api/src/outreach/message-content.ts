/**
 * Źródło treści wiadomości LINKARO, które mogą wyjść do firm: zaproszenie (wersjonowany szablon) i jedno
 * przypomnienie (stała w kodzie). „Claim” ma dziś tylko podgląd i nie jest wysyłalny.
 * Wiadomości Tidyrow nie przechodzą przez LINKARO.
 */
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { COMPANY_NAME_PLACEHOLDER, FOLLOWUP_TEMPLATE_CONTENT, type TemplateContent } from './template-content.js';
import { renderOutreachEmail, templateFingerprint } from './email-template.js';
import { readActiveTemplate } from './template-store.js';
import type { MessageSettings } from './message-preview.js';

export const MESSAGE_TYPES = ['invitation', 'followup'] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];
export type ReviewStatus = 'PASS' | 'NEEDS_REVISION' | 'REVIEW_REQUIRED';

type Db = Pick<pg.Pool, 'query'>;

export interface CurrentMessage {
  type: MessageType;
  messageRef: string;
  contentHash: string;
  subject: string;
  text: string;
}

/** Odcisk tego, co zobaczy odbiorca: treść i układ szablonu oraz adres przycisku. Każda zmiana daje nowy odcisk. */
export function contentHashOf(content: TemplateContent, registerUrl: string): string {
  return createHash('sha256').update(templateFingerprint(content)).update('\n').update(registerUrl).digest('hex');
}

export function describeMessage(type: MessageType, content: TemplateContent, messageRef: string, settings: MessageSettings): CurrentMessage {
  const rendered = renderOutreachEmail({
    companyName: COMPANY_NAME_PLACEHOLDER,
    registerUrl: settings.registerUrl,
    unsubscribeUrl: 'mailto:info@linkaro.co.uk?subject=Unsubscribe',
    content,
  });
  return { type, messageRef, contentHash: contentHashOf(content, settings.registerUrl), subject: rendered.subject, text: rendered.text };
}

export async function currentMessage(db: Db, type: MessageType, settings: MessageSettings): Promise<CurrentMessage | null> {
  if (type === 'followup') return describeMessage('followup', FOLLOWUP_TEMPLATE_CONTENT, 'followup', settings);
  const template = await readActiveTemplate(db);
  return template ? describeMessage('invitation', template.content, `template v${template.versionNo}`, settings) : null;
}

export async function reviewStatus(db: Db, type: MessageType, contentHash: string): Promise<ReviewStatus> {
  const { rows } = await db.query<{ result: 'PASS' | 'NEEDS_REVISION' }>(
    'SELECT result FROM outreach_message_reviews WHERE message_type = $1 AND content_hash = $2 ORDER BY id DESC LIMIT 1',
    [type, contentHash],
  );
  return rows[0]?.result ?? 'REVIEW_REQUIRED';
}

/** Zgoda i review obowiązują tylko dla tej treści, tego adresu i tej nazwy firmy. Wartości są liczone przez nas. */
export function approvedSql(alias: string, type: MessageType, contentHash: string): string {
  if (!/^[0-9a-f]{64}$/.test(contentHash)) throw new Error('Nieprawidłowy odcisk treści');
  return `
   AND EXISTS (SELECT 1 FROM (SELECT p.decision, p.content_hash, p.email_norm, p.recipient_name FROM outreach_contact_approvals p
                               WHERE p.company_id = ${alias}.id AND p.message_type = '${type}' ORDER BY p.id DESC LIMIT 1) l
                WHERE l.decision = 'approved' AND l.content_hash = '${contentHash}'
                  AND l.email_norm = lower(${alias}.email) AND l.recipient_name = ${alias}.name)
   AND (SELECT r.result FROM outreach_message_reviews r WHERE r.message_type = '${type}' AND r.content_hash = '${contentHash}'
         ORDER BY r.id DESC LIMIT 1) = 'PASS'`;
}
