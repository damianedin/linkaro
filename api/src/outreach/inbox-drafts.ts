/**
 * Zapis szkiców odpowiedzi. Szkic zawsze trafia do kolejki właściciela (READY_FOR_DAMIAN / BLOCKED / NEEDS_DAMIAN).
 * Ten moduł niczego nie wysyła: nie ma tu ścieżki do SMTP ani do outreach_sends.
 */
import type pg from 'pg';
import type { PageFetcher } from '../enrichment/fetcher.js';
import type { Intent } from './inbox-intent.js';
import { isDraftIntent, prepareResponse, reviewDraft } from './inbox-response.js';
import { extractWebsiteUrl, verifyWebsite, type WebsiteCheck } from './inbox-website.js';

export interface DraftInput {
  messageId: string;
  intent: Intent;
  subject: string;
  ownText: string;
}

async function checkWebsite(ownText: string, fetcher: PageFetcher): Promise<WebsiteCheck> {
  const url = extractWebsiteUrl(ownText);
  if (!url) return { ok: false, reason: 'Klient nie podał adresu strony.' };
  try {
    return await verifyWebsite(url, fetcher);
  } catch {
    return { ok: false, reason: 'Nie udało się sprawdzić strony.' };
  }
}

export async function storeDraft(pool: pg.Pool, input: DraftInput, fetcher: PageFetcher): Promise<void> {
  const base = { intent: input.intent, subject: null as string | null, body: null as string | null };
  let row: { review_status: 'READY_FOR_DAMIAN' | 'BLOCKED' | 'NEEDS_DAMIAN'; review_issues: string[]; notes: string[]; website: unknown; subject: string | null; body: string | null };

  if (input.intent === 'UNCERTAIN') {
    row = {
      review_status: 'NEEDS_DAMIAN',
      review_issues: [],
      notes: ['Klasyfikacja niepewna: żaden wzorzec nie pasuje jednoznacznie. Przeczytaj wiadomość i odpowiedz ręcznie.'],
      website: null,
      subject: null,
      body: null,
    };
  } else if (!isDraftIntent(input.intent)) {
    return;
  } else if (input.intent === 'HAS_WEBSITE_ALREADY') {
    const website = await checkWebsite(input.ownText, fetcher);
    const opportunity = website.ok ? website.opportunity : null;
    const draft = prepareResponse({ intent: input.intent, subject: input.subject, opportunity });
    if (!draft) {
      // Brak zweryfikowanej okazji: nie wysyłamy ogólnej oferty nowej strony, a sekwencja jest zatrzymana.
      row = {
        review_status: 'BLOCKED',
        review_issues: ['Brak zweryfikowanej okazji: ogólna oferta nowej strony nie jest przygotowywana.'],
        notes: [],
        website,
        subject: null,
        body: null,
      };
    } else {
      const review = reviewDraft(draft, opportunity ? [opportunity.url] : []);
      row = { review_status: review.status, review_issues: review.issues, notes: draft.notes, website, subject: draft.subject, body: draft.body };
    }
  } else {
    const draft = prepareResponse({ intent: input.intent, subject: input.subject });
    if (!draft) return;
    const review = reviewDraft(draft);
    row = { review_status: review.status, review_issues: review.issues, notes: draft.notes, website: null, subject: draft.subject, body: draft.body };
  }

  await pool.query(
    `INSERT INTO inbox_drafts (inbox_message_id, intent, subject, body, review_status, review_issues, notes, website)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (inbox_message_id) DO NOTHING`,
    [
      input.messageId,
      base.intent,
      row.subject,
      row.body,
      row.review_status,
      JSON.stringify(row.review_issues),
      JSON.stringify(row.notes),
      row.website === null ? null : JSON.stringify(row.website),
    ],
  );
}
