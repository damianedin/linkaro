import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { z } from 'zod';
import { isPrivateMailbox } from './audience.js';

/**
 * Pyta linkaro.co.uk, kto się zarejestrował. Strona zwraca wyłącznie skróty SHA-256 adresów i domen,
 * więc żadne dane firm nie opuszczają ani strony, ani panelu. Wyłączone, dopóki brak adresu i tokenu.
 */
const answerSchema = z.object({
  emails: z.array(z.string().length(64)).max(50_000),
  domains: z.array(z.string().length(64)).max(50_000),
});

export const sha256 = (value: string): string => createHash('sha256').update(value.trim().toLowerCase()).digest('hex');

export function matchRegistrations(
  companies: { id: string; email: string }[],
  answer: z.infer<typeof answerSchema>,
): { id: string; matchedBy: 'email' | 'domain' }[] {
  const emails = new Set(answer.emails);
  const domains = new Set(answer.domains);
  const matches: { id: string; matchedBy: 'email' | 'domain' }[] = [];
  for (const company of companies) {
    if (emails.has(sha256(company.email))) matches.push({ id: company.id, matchedBy: 'email' });
    // Domena identyfikuje firmę tylko poza darmowymi skrzynkami.
    else if (!isPrivateMailbox(company.email) && domains.has(sha256(company.email.slice(company.email.lastIndexOf('@') + 1)))) {
      matches.push({ id: company.id, matchedBy: 'domain' });
    }
  }
  return matches;
}

export type SyncResult = { configured: false } | { configured: true; matched: number };

export async function syncRegistrations(
  pool: pg.Pool,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<SyncResult> {
  const url = env.REGISTRATION_SYNC_URL?.trim();
  const tokenFile = env.REGISTRATION_SYNC_TOKEN_FILE?.trim();
  if (!url || !tokenFile) return { configured: false };
  if (!url.startsWith('https://')) throw new Error('REGISTRATION_SYNC_URL musi być HTTPS');
  const token = readFileSync(tokenFile, 'utf8').trim();
  const response = await fetcher(url, {
    headers: { 'X-Sync-Token': token, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Strona odpowiedziała kodem ${response.status}`);
  const answer = answerSchema.parse(await response.json());
  const companies = await pool.query<{ id: string; email: string }>(
    `SELECT id, email FROM companies c WHERE email IS NOT NULL AND source_code <> 'fixture'
       AND NOT EXISTS (SELECT 1 FROM company_registrations r WHERE r.company_id = c.id)`,
  );
  let matched = 0;
  for (const match of matchRegistrations(companies.rows, answer)) {
    const inserted = await pool.query(
      'INSERT INTO company_registrations (company_id, matched_by) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [match.id, match.matchedBy],
    );
    matched += inserted.rowCount ?? 0;
  }
  return { configured: true, matched };
}
