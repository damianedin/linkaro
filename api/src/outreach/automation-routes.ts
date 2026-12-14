import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { loadMailConfig } from '../mail/config.js';
import { readSmtpPassword } from '../mail/secret.js';
import { createSmtpTransport } from '../mail/transport.js';
import { collectReport, renderReport } from './daily-report.js';
import { inboundMailSchema, processInboundMail } from './inbox-service.js';
import {
  approveDraft,
  loadDraft,
  companyTimeline,
  listInbox,
  markCompanyInboxRead,
  markCompanyInboxUnread,
  markInboxRead,
  markInboxUnread,
  restoreCompanyInbox,
  restoreMessage,
  restoreUnmatched,
  softDeleteCompanyInbox,
  softDeleteMessage,
  softDeleteUnmatched,
  unmatchedMessages,
} from './inbox-view.js';
import { findCompany } from './message-preview.js';
import { syncRegistrations } from './registration-sync.js';
import { findReply, ownerAlertNotice } from './reply-notice.js';
import type { OutreachSendService } from './send-service.js';

type Env = Record<string, string | undefined>;

const followupBody = z.object({ enabled: z.boolean(), confirm: z.literal(true) });
const sendBody = z.object({ confirm: z.literal(true) });
const uuid = z.string().uuid();
const inboxFilter = z.enum(['all', 'unread', 'unmatched', 'test', 'system']);
const unmatchedFrom = z.string().trim().toLowerCase().min(3).max(320);
const errorBody = (code: string, message: string) => ({ error: { code, message } });

const londonDate = (now: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);

export interface AutomationDeps {
  pool: pg.Pool;
  env: Env;
  service: OutreachSendService;
  guards: { admin: preHandlerHookHandler; ingest: preHandlerHookHandler };
  /** Mail do właściciela (raport, powiadomienie). Podmieniane w testach, żeby nic nie wychodziło do SMTP. */
  sendOwnerMail?: (to: string, subject: string, text: string) => Promise<void>;
}

/** Endpointy automatyzacji: poczta przychodząca, raport poranny, rejestracje i przypomnienia. */
export function registerAutomationRoutes(app: FastifyInstance, deps: AutomationDeps): void {
  const { pool, env, service, guards } = deps;
  const sendOwnerMail =
    deps.sendOwnerMail ??
    (async (to: string, subject: string, text: string) => {
      const config = loadMailConfig(env);
      const transport = createSmtpTransport(config, readSmtpPassword(config.passwordFile));
      await transport.sendMail({
        from: { name: config.fromName, address: config.fromAddress },
        to,
        subject,
        text,
        // Autorespondery nie powinny odpowiadać na pocztę z automatu.
        headers: { 'Auto-Submitted': 'auto-generated' },
      });
    });

  /** n8n przekazuje każdą nową wiadomość ze skrzynki info@. Treść maila nie trafia do logów. */
  app.post('/api/inbox/messages', { preHandler: guards.ingest, bodyLimit: 512 * 1024 }, async (request, reply) => {
    const body = inboundMailSchema.safeParse(request.body);
    if (!body.success) return reply.code(422).send(errorBody('VALIDATION', 'Nieprawidłowe dane wiadomości'));
    const outcome = await processInboundMail(pool, body.data);
    const to = env.REPORT_EMAIL_TO?.trim();
    if (outcome.result === 'reply' && to) {
      // Odpowiedź jest już zapisana: błąd powiadomienia nie może cofnąć ani powtórzyć jej obsługi.
      try {
        const found = await findReply(pool, body.data.messageId);
        const notice = found ? ownerAlertNotice(found) : null;
        if (notice) await sendOwnerMail(to, notice.subject, notice.text);
      } catch (error) {
        request.log.warn({ code: (error as { code?: string }).code }, 'Nie wysłano powiadomienia o odpowiedzi');
      }
    }
    return outcome;
  });

  /** Raport poranny: najwyżej raz dziennie (data w Londynie), tylko na adres z ustawień serwera. */
  app.post('/api/report/daily', { preHandler: guards.ingest }, async (_request, reply) => {
    const to = env.REPORT_EMAIL_TO?.trim();
    if (!to) return reply.code(409).send(errorBody('NOT_CONFIGURED', 'Brak REPORT_EMAIL_TO'));
    const date = londonDate(new Date());
    // Rezerwacja dnia przed wysyłką chroni przed dwoma raportami przy równoległych wywołaniach.
    const claim = await pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('daily_report', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       WHERE app_settings.value->>'date' IS DISTINCT FROM $2
       RETURNING key`,
      [JSON.stringify({ date }), date],
    );
    if ((claim.rowCount ?? 0) === 0) return { sent: false, reason: 'already_sent', date };
    try {
      const report = renderReport(await collectReport(pool), date);
      await sendOwnerMail(to, report.subject, report.text);
    } catch (error) {
      await pool.query(`UPDATE app_settings SET value = '{}' WHERE key = 'daily_report'`);
      throw error;
    }
    return { sent: true, date };
  });

  app.get('/api/report/daily/preview', { preHandler: guards.admin }, async () =>
    renderReport(await collectReport(pool), londonDate(new Date())),
  );

  app.post('/api/registrations/sync', { preHandler: guards.ingest }, async () => syncRegistrations(pool, env));

  app.post('/api/outreach/followup', { preHandler: guards.admin }, async (request, reply) => {
    const body = followupBody.safeParse(request.body);
    if (!body.success) return reply.code(400).send(errorBody('CONFIRM_REQUIRED', 'Zmiana przypomnień wymaga potwierdzenia'));
    if (body.data.enabled && !(await service.isInboxConnected())) {
      return reply.code(409).send(errorBody('INBOX_NOT_CONNECTED', 'Najpierw podłącz skrzynkę info@ w n8n'));
    }
    await service.setFollowupEnabled(body.data.enabled, 'admin');
    return service.autoState();
  });

  /** Ręczne przypomnienie (przycisk przy firmie). Te same warunki co w automacie, bez ograniczenia do spółek. */
  app.post<{ Params: { id: string } }>('/api/outreach/companies/:id/followup', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    if (!sendBody.safeParse(request.body).success) {
      return reply.code(400).send(errorBody('CONFIRM_REQUIRED', 'Wysyłka wymaga jawnego potwierdzenia w panelu'));
    }
    const outcome = await service.sendFollowup(id.data, 'manual');
    if (outcome.ok) return { messageId: outcome.messageId, email: outcome.email };
    const status = outcome.code === 'NOT_FOUND' ? 404 : outcome.code === 'SEND_FAILED' ? 502 : 409;
    return reply.code(status).send({ ...errorBody(outcome.code, outcome.message), ...(outcome.blockers ? { blockers: outcome.blockers } : {}) });
  });

  app.get<{ Params: { id: string } }>('/api/outreach/companies/:id/followup-preview', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    const company = await findCompany(pool, id.data);
    const preview = company ? await service.followupPreview(company) : null;
    return preview ?? reply.code(404).send(errorBody('NOT_FOUND', 'Brak firmy lub aktywnego szablonu'));
  });

  /** Oś czasu firmy od najstarszej do najnowszej: odpowiedzi, pierwszy kontakt i follow-upy. */
  app.get<{ Params: { id: string } }>('/api/companies/:id/inbox', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    return companyTimeline(pool, id.data);
  });

  /** Skrzynka: wątki firm i nieprzypisanej korespondencji (najnowsza aktywność pierwsza) oraz liczniki filtrów. */
  app.get<{ Querystring: { filter?: string } }>('/api/inbox', { preHandler: guards.admin }, async (request, reply) => {
    const filter = inboxFilter.safeParse(request.query.filter ?? 'all');
    if (!filter.success) return reply.code(400).send(errorBody('INVALID_FILTER', 'Nieznany filtr Skrzynki'));
    return listInbox(pool, filter.data);
  });

  /** Nieprzypisana korespondencja jednego adresu nadawcy, od najstarszej. */
  app.get<{ Querystring: { from?: string } }>('/api/inbox/unmatched', { preHandler: guards.admin }, async (request, reply) => {
    const from = unmatchedFrom.safeParse(request.query.from);
    if (!from.success) return reply.code(400).send(errorBody('INVALID_SENDER', 'Nieprawidłowy adres nadawcy'));
    return { messages: await unmatchedMessages(pool, from.data) };
  });

  app.post<{ Params: { id: string } }>('/api/inbox/:id/read', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    if (!(await markInboxRead(pool, id.data))) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono wiadomości'));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/inbox/:id/unread', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    if (!(await markInboxUnread(pool, id.data))) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono wiadomości'));
    return { ok: true };
  });

  /** Miękkie usunięcie wiadomości ze Skrzynki. Nie usuwa blokad ani historii wysyłki. */
  app.post<{ Params: { id: string } }>('/api/inbox/:id/delete', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    if (!(await softDeleteMessage(pool, id.data))) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono wiadomości'));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/inbox/:id/restore', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    if (!(await restoreMessage(pool, id.data))) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono usuniętej wiadomości'));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/companies/:id/inbox/read', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    return { updated: await markCompanyInboxRead(pool, id.data) };
  });

  app.post<{ Params: { id: string } }>('/api/companies/:id/inbox/unread', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    return { updated: await markCompanyInboxUnread(pool, id.data) };
  });

  /** Usunięcie konwersacji firmy ze Skrzynki: tylko wiersze inbox_messages, bez blokad i historii wysyłki. */
  app.post<{ Params: { id: string } }>('/api/companies/:id/inbox/delete', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    return { deleted: await softDeleteCompanyInbox(pool, id.data) };
  });

  app.post<{ Params: { id: string } }>('/api/companies/:id/inbox/restore', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    return { restored: await restoreCompanyInbox(pool, id.data) };
  });

  /** Szkic odpowiedzi (podgląd). Tylko odczyt: nic nie jest wysyłane. */
  app.get<{ Params: { id: string } }>('/api/inbox/:id/draft', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    const draft = await loadDraft(pool, id.data);
    if (!draft) return reply.code(404).send(errorBody('NOT_FOUND', 'Brak szkicu dla tej wiadomości'));
    return { draft };
  });

  /** Zatwierdzenie szkicu przez właściciela. Nie wysyła odpowiedzi; firmy testowe są zawsze odrzucane. */
  app.post<{ Params: { id: string } }>('/api/inbox/:id/draft/approve', { preHandler: guards.admin }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    const outcome = await approveDraft(pool, id.data);
    if (outcome === 'missing') return reply.code(404).send(errorBody('NOT_FOUND', 'Brak szkicu dla tej wiadomości'));
    if (outcome === 'not_ready') return reply.code(409).send(errorBody('DRAFT_NOT_READY', 'Szkicu nie można zatwierdzić (brak gotowości albo firma testowa)'));
    return { ok: true };
  });

  app.post<{ Body: { from?: string } }>('/api/inbox/unmatched/delete', { preHandler: guards.admin }, async (request, reply) => {
    const from = unmatchedFrom.safeParse(request.body?.from);
    if (!from.success) return reply.code(400).send(errorBody('INVALID_SENDER', 'Nieprawidłowy adres nadawcy'));
    return { deleted: await softDeleteUnmatched(pool, from.data) };
  });

  app.post<{ Body: { from?: string } }>('/api/inbox/unmatched/restore', { preHandler: guards.admin }, async (request, reply) => {
    const from = unmatchedFrom.safeParse(request.body?.from);
    if (!from.success) return reply.code(400).send(errorBody('INVALID_SENDER', 'Nieprawidłowy adres nadawcy'));
    return { restored: await restoreUnmatched(pool, from.data) };
  });
}
