/**
 * CONTROL CENTER: główne przełączniki automatyki (app_settings). Jedno źródło prawdy dla API, n8n i Company 360.
 * Przełącznik daje tylko pozwolenie: każda wiadomość nadal przechodzi wszystkie bramki w OutreachSendService.
 * Wyłączenie działa natychmiast; włączenie wysyłki wymaga braku blokad. Brak zapisu = wysyłka wyłączona.
 */
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { describeContactWindow, isWithinContactWindow, nextContactWindow } from './business-hours.js';
import { SEND_BLOCKER_LABEL } from './manual-send.js';
import type { OutreachSendService } from './send-service.js';

export const SWITCHES = { automation: 'automation_master', auto_send: 'auto_send', outreach: 'outreach_master', social_posting: 'social_posting' } as const;
export type SwitchName = keyof typeof SWITCHES;

/** Wewnętrzne operacje: włączone, dopóki administrator ich nie wstrzyma. */
export async function automationEnabled(pool: pg.Pool): Promise<boolean> {
  const { rows } = await pool.query<{ enabled: boolean }>(`SELECT coalesce((value->>'enabled')::boolean, false) AS enabled FROM app_settings WHERE key = 'automation_master'`);
  return rows[0]?.enabled ?? true;
}

/** Publikacje: tylko po wyraźnym włączeniu (brak zapisu = wyłączone). */
export async function socialPostingEnabled(pool: pg.Pool): Promise<boolean> {
  const { rows } = await pool.query<{ enabled: boolean }>(`SELECT coalesce((value->>'enabled')::boolean, false) AS enabled FROM app_settings WHERE key = 'social_posting'`);
  return rows[0]?.enabled ?? false;
}

/**
 * Udokumentowana akceptacja lub przegląd polityki outreach (kto, kiedy, dokument). null = wycofanie.
 * linkaro = false: decyzja dotyczy tylko Tidyrow; przełączniki wolno włączyć, a wysyłki LINKARO nadal są zablokowane.
 */
const complianceSchema = z.object({
  record: z.object({ reviewer: z.string().trim().min(2).max(120), reviewed_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), policy_ref: z.string().trim().min(5).max(300), linkaro: z.boolean().optional() }).nullable(),
  confirm: z.literal(true),
});

const changeSchema = z.object({ name: z.enum(['automation', 'auto_send', 'outreach', 'social_posting']), enabled: z.boolean(), by: z.string().trim().min(2).max(80), confirm: z.literal(true) });

export function registerControlRoutes(app: FastifyInstance, pool: pg.Pool, service: OutreachSendService, guards: { admin: preHandlerHookHandler }): void {
  const preHandler = guards.admin;

  /** Blokady włączenia: te same, które zatrzymują pojedynczą wysyłkę (bez samego przełącznika, który właśnie zmieniamy). */
  const blockersFor = async (name: SwitchName) => {
    if (name === 'automation' || name === 'social_posting') return [];
    const [{ blockers }, gates] = await Promise.all([service.readiness(), service.outreachGates()]);
    // Auto-wysyłka i kontakt to dwa poziomy: STOP nie blokuje ustawienia auto, a wysyłka i tak sprawdza oba.
    return blockers.filter((code) => code !== 'outreach_stopped' && !(code === 'compliance_review_required' && gates.complianceRecorded)).map((code) => ({ code, label: SEND_BLOCKER_LABEL[code] }));
  };

  const state = async () => {
    const [social, automation, autoSend, gates, rows, outreachBlockers, autoBlockers, history] = await Promise.all([
      socialPostingEnabled(pool),
      automationEnabled(pool),
      service.isAutoEnabled(),
      service.outreachGates(),
      service.outreachStates(),
      blockersFor('outreach'),
      blockersFor('auto_send'),
      pool.query<{ actor: string; occurred_at: Date; details: { switch: string; from: boolean; to: boolean; by: string } }>(
        `SELECT actor, occurred_at, details FROM activity_log WHERE action = 'control_switch' ORDER BY id DESC LIMIT 10`),
    ]);
    const now = new Date();
    const open = isWithinContactWindow(now);
    return {
      automation, auto_send: autoSend, outreach: gates.outreachEnabled, social_posting: social,
      queue: {
        ready: rows.filter((row) => row.status === 'READY_FOR_QUEUE' || row.status === 'SCHEDULED').length,
        waiting: rows.filter((row) => row.status === 'CONTACT_READY' || row.status === 'APPROVED_FOR_CONTACT' || row.status === 'APPROVAL_STALE').length,
      },
      business_hours: { open, next: open ? null : describeContactWindow(nextContactWindow(now)) },
      blockers: { outreach: outreachBlockers, auto_send: autoBlockers },
      history: history.rows.map((row) => ({ ...row.details, changed_at: row.occurred_at.toISOString() })),
    };
  };

  app.get('/api/control', { preHandler }, state);

  /**
   * Bramka dla workflow n8n (tylko odczyt, same tak/nie, bez danych). Publikacja: tylko przełącznik publikacji (niezależnie od automatyki i kontaktu z klientami).
   * Kontakt zewnętrzny: automatyka włączona i kontakt aktywny. Błąd odczytu = brak zgody (workflow się zatrzymuje).
   */
  app.get('/api/control/gate', async () => {
    const [automation, social, gates] = await Promise.all([automationEnabled(pool), socialPostingEnabled(pool), service.outreachGates()]);
    return { automation, publish: social, external_contact: automation && gates.outreachEnabled && gates.complianceReviewed };
  });

  app.get('/api/control/compliance', { preHandler }, async () => {
    const { rows } = await pool.query(`SELECT value FROM app_settings WHERE key = 'outreach_compliance'`);
    return { record: rows[0]?.value ?? null };
  });

  app.post('/api/control/compliance', { preHandler }, async (request, reply) => {
    const body = complianceSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: { code: 'VALIDATION', message: 'Wymagane: reviewer, reviewed_at, policy_ref i potwierdzenie' } });
    const { record } = body.data;
    if (record) await pool.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('outreach_compliance', $1, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(record)]);
    else await pool.query(`DELETE FROM app_settings WHERE key = 'outreach_compliance'`);
    await pool.query(`INSERT INTO activity_log (actor, action, details) VALUES ('admin', 'outreach_compliance', $1)`, [JSON.stringify(record ?? { withdrawn: true })]);
    return { recorded: record !== null };
  });

  app.post('/api/control', { preHandler }, async (request, reply) => {
    const body = changeSchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: { code: 'CONFIRM_REQUIRED', message: 'Zmiana przełącznika wymaga potwierdzenia' } });
    const { name, enabled, by } = body.data;
    if (enabled) {
      const blockers = await blockersFor(name);
      if (blockers.length > 0) return reply.code(409).send({ error: { code: 'BLOCKED', message: 'Nie można włączyć' }, blockers });
    }
    const current = name === 'social_posting' ? await socialPostingEnabled(pool) : name === 'automation' ? await automationEnabled(pool) : name === 'auto_send' ? await service.isAutoEnabled() : (await service.outreachGates()).outreachEnabled;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [SWITCHES[name], JSON.stringify({ enabled })]);
      await client.query(`INSERT INTO activity_log (actor, action, details) VALUES ('admin', 'control_switch', $1)`, [JSON.stringify({ switch: name, from: current, to: enabled, by })]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return state();
  });
}
