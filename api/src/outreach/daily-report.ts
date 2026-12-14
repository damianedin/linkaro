import type pg from 'pg';

export interface ReportData {
  newCompanies: number;
  queued: number;
  invitations: number;
  followups: number;
  failed: number;
  registrations: number;
  autoEnabled: boolean;
  replies: { company: string; from: string; subject: string }[];
  unsubscribes: number;
  bounces: number;
  /** Prośby o wypis z adresów, których nie ma przy żadnej firmie: warto sprawdzić ręcznie. */
  unmatched: string[];
}

export async function collectReport(pool: pg.Pool): Promise<ReportData> {
  const since = `now() - interval '24 hours'`;
  const counts = await pool.query<Record<string, number | boolean>>(`SELECT
    (SELECT count(*)::int FROM companies WHERE created_at > ${since} AND source_code <> 'fixture') AS "newCompanies",
    (SELECT count(*)::int FROM companies_awaiting_contact) AS queued,
    (SELECT count(*)::int FROM outreach_sends WHERE status = 'sent' AND sent_at > ${since}) AS invitations,
    (SELECT count(*)::int FROM outreach_followups WHERE status = 'sent' AND sent_at > ${since}) AS followups,
    (SELECT count(*)::int FROM outreach_sends WHERE status = 'failed' AND created_at > ${since})
      + (SELECT count(*)::int FROM outreach_followups WHERE status = 'failed' AND created_at > ${since}) AS failed,
    (SELECT count(*)::int FROM company_registrations WHERE detected_at > ${since}) AS registrations,
    (SELECT count(*)::int FROM inbox_messages WHERE kind = 'unsubscribe' AND created_at > ${since}) AS unsubscribes,
    (SELECT count(*)::int FROM inbox_messages WHERE kind = 'bounce' AND created_at > ${since}) AS bounces,
    coalesce((SELECT (value->>'enabled')::boolean FROM app_settings WHERE key = 'auto_send'), false) AS "autoEnabled"`);
  const replies = await pool.query<ReportData['replies'][number]>(
    `SELECT c.name AS company, m.from_email AS "from", m.subject FROM inbox_messages m JOIN companies c ON c.id = m.company_id
      WHERE m.kind = 'reply' AND m.created_at > ${since} ORDER BY m.created_at DESC LIMIT 30`,
  );
  const unmatched = await pool.query<{ from_email: string }>(
    `SELECT from_email FROM inbox_messages WHERE kind = 'unmatched_unsubscribe' AND created_at > ${since} LIMIT 20`,
  );
  return {
    ...(counts.rows[0] as unknown as Omit<ReportData, 'replies' | 'unmatched'>),
    replies: replies.rows,
    unmatched: unmatched.rows.map((row) => row.from_email),
  };
}

/** Jedna bezpieczna linia z obcej treści (bez znaków sterujących i łamania nagłówków). */
export const cleanLine = (value: string): string => value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 150);

/** Zwykły tekst: bez HTML od obcych nadawców w raporcie. */
export function renderReport(data: ReportData, date: string): { subject: string; text: string } {
  const lines = [
    `LINKARO – raport z ostatnich 24 godzin (${date})`,
    '',
    `Nowe firmy w bazie: ${data.newCompanies}`,
    `Firmy w kolejce bez e-maila: ${data.queued}`,
    `Wysłane zaproszenia: ${data.invitations}`,
    `Wysłane przypomnienia: ${data.followups}`,
    `Nieudane wysyłki: ${data.failed}`,
    `Nowe rejestracje na stronie: ${data.registrations}`,
    `Wypisy: ${data.unsubscribes}`,
    `Zwroty (zły adres): ${data.bounces}`,
    `AUTO MODE: ${data.autoEnabled ? 'włączony' : 'wyłączony'}`,
  ];
  if (data.replies.length > 0) {
    lines.push('', 'Odpowiedzi od firm (szczegóły w panelu i w skrzynce info@linkaro.co.uk):');
    for (const reply of data.replies) lines.push(`- ${cleanLine(reply.company)} <${cleanLine(reply.from)}>: ${cleanLine(reply.subject)}`);
  }
  if (data.unmatched.length > 0) {
    lines.push('', 'Prośby o wypis z nieznanych adresów (zablokowane; sprawdź, której firmy dotyczą):');
    for (const address of data.unmatched) lines.push(`- ${cleanLine(address)}`);
  }
  const subject = `LINKARO ${date}: odpowiedzi ${data.replies.length}, wysłane ${data.invitations + data.followups}, nowe firmy ${data.newCompanies}`;
  return { subject, text: `${lines.join('\n')}\n` };
}
