import { currentMessage, MESSAGE_TYPES, reviewStatus } from './message-content.js';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { templateFingerprint } from './email-template.js';
import { MAIL_FROM_ADDRESS } from '../mail/config.js';
import { SEND_BLOCKER_LABEL, type SendBlocker } from './manual-send.js';
import { buildPreview, findCompany, loadMessageSettings } from './message-preview.js';
import { OutreachSendService } from './send-service.js';
import { suppressContact } from './suppression.js';
import { DEFAULT_TEMPLATE_CONTENT, parseTemplateContent, TemplateContentError } from './template-content.js';
import {
  ACTOR_ADMIN,
  activateTemplateVersion,
  isTemplateStorageMissing,
  readActiveTemplate,
  readTemplateState,
  saveTemplateVersion,
  TemplateConflictError,
  TemplateVersionNotFoundError,
} from './template-store.js';

const uuid = z.string().uuid();

const STORAGE_MISSING_MESSAGE = 'Zapisywanie wersji szablonu wymaga migracji 010, która czeka na zgodę administratora.';

const saveBodySchema = z.object({
  baseVersionNo: z.number().int().min(0),
  content: z.unknown(),
});

const sendBodySchema = z.object({ confirm: z.literal(true) });
const autoBodySchema = z.object({ enabled: z.boolean(), confirm: z.literal(true) });
const approvalBodySchema = z.object({
  decision: z.enum(['approve', 'defer', 'revoke']),
  message_type: z.enum(MESSAGE_TYPES).default('invitation'),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  confirm: z.literal(true),
});
const reviewBodySchema = z.object({
  result: z.enum(['PASS', 'NEEDS_REVISION']),
  content_hash: z.string().regex(/^[0-9a-f]{64}$/),
  notes: z.string().trim().max(500).optional(),
  confirm: z.literal(true),
});

const activateBodySchema = z.object({
  versionNo: z.number().int().min(1),
  expectedActiveVersionNo: z.number().int().min(0),
});

export const PREVIEW_FRAME_CSP =
  "default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

export interface MessageGuards {
  admin: preHandlerHookHandler;
  /** Token automatyzacji (n8n). Bez niego endpoint kroku AUTO MODE nie jest rejestrowany. */
  ingest?: preHandlerHookHandler;
}

function errorBody(code: string, message: string) {
  return { error: { code, message } };
}

/**
 * Panel „Wiadomości e-mail”: podgląd firmy, edycja treści szablonu (wersje niezmienne) i ręczna aktywacja.
 * Nic tu nie wysyła wiadomości i nie łączy się z SMTP. Wysyłka pozostaje zablokowana dopóki
 * LEGAL_RULES_APPROVED nie jest true (oraz do osobnej aktywacji wysyłki).
 */
export function registerOutreachMessageRoutes(
  app: FastifyInstance,
  pool: pg.Pool,
  env: Record<string, string | undefined>,
  guards: MessageGuards,
  sendService?: OutreachSendService,
): void {
  const settings = loadMessageSettings(env);
  const preHandler = guards.admin;
  const legalRulesApproved = env.LEGAL_RULES_APPROVED === 'true';
  const service = sendService ?? new OutreachSendService({ pool, env, settings, logoPath: null });

  app.get('/api/outreach/candidates', { preHandler }, async () => {
    const result = await pool.query(
      `SELECT id, name, email, status
         FROM companies
        WHERE email IS NOT NULL AND source_code <> 'fixture'
        ORDER BY (status = 'approved') DESC, name
        LIMIT 200`,
    );
    return { items: result.rows };
  });

  /** Podgląd dla firmy z aktywną wersją szablonu; bez aktywnej wersji: treść domyślna (wersja 0, szkic). */
  async function previewFor(rawId: string) {
    const id = uuid.safeParse(rawId);
    if (!id.success) return { ok: false as const, status: 400, body: errorBody('INVALID_ID', 'Nieprawidłowy identyfikator') };
    const company = await findCompany(pool, id.data);
    if (!company) return { ok: false as const, status: 404, body: errorBody('NOT_FOUND', 'Nie znaleziono firmy') };
    const active = await readActiveTemplate(pool);
    const template = active ?? {
      versionNo: 0,
      content: DEFAULT_TEMPLATE_CONTENT,
      templateHash: templateFingerprint(DEFAULT_TEMPLATE_CONTENT),
      createdBy: 'default',
      createdAt: new Date(0),
    };
    const preview = await buildPreview(pool, company, settings, template, service.previewImages());
    return { ok: true as const, preview: { ...preview, templateDraft: active === null } };
  }

  app.get<{ Params: { id: string } }>('/api/outreach/companies/:id/preview', { preHandler }, async (request, reply) => {
    const result = await previewFor(request.params.id);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return result.preview;
  });

  /**
   * Sam HTML maila do ramki w panelu (zwykły adres zamiast srcdoc: część przeglądarek dziedziczy w srcdoc
   * regułę frame-ancestors 'none' panelu i pokazuje pustą ramkę). Własna, wąska polityka: bez skryptów,
   * bez formularzy, obrazy tylko data:/https, osadzanie wyłącznie w panelu (ta sama domena).
   */
  app.get<{ Params: { id: string } }>('/api/outreach/companies/:id/preview.html', { preHandler }, async (request, reply) => {
    const result = await previewFor(request.params.id);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return reply
      .header('Content-Security-Policy', PREVIEW_FRAME_CSP)
      .header('X-Frame-Options', 'SAMEORIGIN')
      .type('text/html; charset=utf-8')
      .send(result.preview.email.html);
  });

  /** Tylko odczyt: nigdy nie tworzy wersji ani aktywacji. */
  app.get('/api/outreach/template', { preHandler }, async () => {
    const state = await readTemplateState(pool);
    const missing: string[] = [];
    const readiness = await service.readiness();
    return {
      senderEmail: MAIL_FROM_ADDRESS,
      headVersionNo: state.headVersionNo,
      head: state.head && { versionNo: state.head.versionNo, content: state.head.content, templateHash: state.head.templateHash },
      active: state.active && {
        versionNo: state.active.versionNo,
        content: state.active.content,
        templateHash: state.active.templateHash,
        activatedBy: state.activatedBy,
        activatedAt: state.activatedAt,
        fingerprint: templateFingerprint(state.active.content),
      },
      versions: state.versions,
      canActivate: missing.length === 0,
      missingSettings: missing,
      sending: { enabled: readiness.blockers.length === 0, legalRulesApproved },
    };
  });

  app.post('/api/outreach/template/versions', { preHandler }, async (request, reply) => {
    const body = saveBodySchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send(errorBody('INVALID_BODY', 'Nieprawidłowe dane żądania'));
    let content;
    try {
      content = parseTemplateContent(body.data.content);
    } catch (error) {
      if (error instanceof TemplateContentError) {
        return reply.code(422).send({ error: { code: 'INVALID_CONTENT', message: 'Treść szablonu jest niepoprawna' }, issues: error.issues });
      }
      throw error;
    }
    try {
      const version = await saveTemplateVersion(pool, { baseVersionNo: body.data.baseVersionNo, content, actor: ACTOR_ADMIN });
      return reply.code(201).send({ version });
    } catch (error) {
      if (isTemplateStorageMissing(error)) return reply.code(409).send(errorBody('TEMPLATE_STORAGE_MISSING', STORAGE_MISSING_MESSAGE));
      if (error instanceof TemplateConflictError) {
        return reply.code(409).send({
          error: { code: 'VERSION_CONFLICT', message: 'Szablon został zmieniony przez kogoś innego. Odśwież i spróbuj ponownie.' },
          headVersionNo: error.currentVersionNo,
        });
      }
      throw error;
    }
  });

  app.post('/api/outreach/template/activate', { preHandler }, async (request, reply) => {
    const body = activateBodySchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send(errorBody('INVALID_BODY', 'Nieprawidłowe dane żądania'));
    try {
      const result = await activateTemplateVersion(pool, {
        versionNo: body.data.versionNo,
        expectedActiveVersionNo: body.data.expectedActiveVersionNo,
        actor: ACTOR_ADMIN,
      });
      return reply.code(200).send({ activeVersionNo: result.activeVersionNo });
    } catch (error) {
      if (isTemplateStorageMissing(error)) return reply.code(409).send(errorBody('TEMPLATE_STORAGE_MISSING', STORAGE_MISSING_MESSAGE));
      if (error instanceof TemplateVersionNotFoundError) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie ma takiej wersji szablonu'));
      if (error instanceof TemplateConflictError) {
        const message =
          error.code === 'ALREADY_ACTIVE'
            ? 'Ta wersja jest już aktywna'
            : 'Aktywna wersja zmieniła się w międzyczasie. Odśwież panel.';
        return reply.code(409).send({ error: { code: error.code, message }, activeVersionNo: error.currentVersionNo });
      }
      throw error;
    }
  });

  const labelled = (blockers: SendBlocker[]) => blockers.map((code) => ({ code, label: SEND_BLOCKER_LABEL[code] }));

  app.get('/api/outreach/send-status', { preHandler }, async () => {
    const { blockers } = await service.readiness();
    return { enabled: blockers.length === 0, blockers: labelled(blockers) };
  });

  /** Wysyłka ręczna do jednej firmy (przycisk przy firmie). Wymaga jawnego potwierdzenia w panelu. */
  app.post<{ Params: { id: string } }>('/api/outreach/companies/:id/send', { preHandler }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    if (!sendBodySchema.safeParse(request.body).success) {
      return reply.code(400).send(errorBody('CONFIRM_REQUIRED', 'Wysyłka wymaga jawnego potwierdzenia w panelu'));
    }
    const outcome = await service.sendToCompany(id.data, 'manual');
    if (outcome.ok) return reply.code(200).send({ messageId: outcome.messageId, email: outcome.email });
    const status = outcome.code === 'NOT_FOUND' ? 404 : outcome.code === 'SEND_FAILED' ? 502 : 409;
    return reply.code(status).send({ ...errorBody(outcome.code, outcome.message), ...(outcome.blockers ? { blockers: outcome.blockers } : {}) });
  });

  /** AUTO MODE: stan (włączony, wysłane dziś, limit, pozostałe firmy, blokady). */
  app.get('/api/outreach/auto', { preHandler }, async () => service.autoState());

  /** AUTO MODE: włączenie lub wyłączenie (trwałe). Wysyłka idzie w tle, po jednej wiadomości co kilkadziesiąt sekund. */
  app.post('/api/outreach/auto', { preHandler }, async (request, reply) => {
    const body = autoBodySchema.safeParse(request.body);
    if (!body.success) return reply.code(400).send(errorBody('CONFIRM_REQUIRED', 'Zmiana AUTO MODE wymaga potwierdzenia w panelu'));
    if (body.data.enabled) {
      const { blockers } = await service.readiness();
      if (blockers.length > 0) {
        return reply.code(409).send({ ...errorBody('SEND_BLOCKED', 'Wysyłka jest zablokowana'), blockers: labelled(blockers) });
      }
    }
    await service.setAutoEnabled(body.data.enabled, ACTOR_ADMIN);
    return reply.code(200).send(await service.autoState());
  });

  /**
   * Jeden krok AUTO MODE wywoływany przez n8n (Bearer, workflow „LINKARO: wysyłka zaproszeń (AUTO MODE)”).
   * Wysyła najwyżej jeden mail; każdy przechodzi kontrolę nazwy firmy-adresata. Gdy AUTO MODE jest wyłączony
   * w panelu, krok nic nie robi.
   */
  if (guards.ingest) {
    app.post('/api/outreach/auto/tick', { preHandler: guards.ingest }, async () => {
      const result = await service.autoTick();
      return { result, last: service.lastAutoAttempt(), state: await service.autoState() };
    });
  }

  /** Treści LINKARO, które mogą wyjść, z aktualnym wynikiem Communication Review. */
  app.get('/api/outreach/messages', { preHandler }, async () => {
    const items = [];
    for (const type of MESSAGE_TYPES) {
      const message = await currentMessage(pool, type, settings);
      if (!message) continue;
      items.push({
        brand: 'LINKARO', channel: 'EMAIL', message_type: type, message_ref: message.messageRef, content_hash: message.contentHash,
        subject: message.subject, text: message.text, review: await reviewStatus(pool, type, message.contentHash),
      });
    }
    return { items, not_sendable: [{ brand: 'LINKARO', message_type: 'claim', reason: 'tylko podgląd, brak ścieżki wysyłki' }] };
  });

  /** Communication Review dokładnie tej treści, którą recenzent widział (content_hash). */
  app.post<{ Params: { type: string } }>('/api/outreach/messages/:type/review', { preHandler }, async (request, reply) => {
    const type = z.enum(MESSAGE_TYPES).safeParse(request.params.type);
    const body = reviewBodySchema.safeParse(request.body);
    if (!type.success || !body.success) return reply.code(400).send(errorBody('CONFIRM_REQUIRED', 'Review wymaga potwierdzenia'));
    const message = await currentMessage(pool, type.data, settings);
    if (!message || message.contentHash !== body.data.content_hash) {
      return reply.code(409).send(errorBody('CONTENT_CHANGED', 'Treść zmieniła się; przejrzyj aktualną wersję'));
    }
    await pool.query(
      `INSERT INTO outreach_message_reviews (message_type, content_hash, message_ref, subject, body_text, result, notes, reviewed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [type.data, message.contentHash, message.messageRef, message.subject, message.text, body.data.result, body.data.notes ?? null, ACTOR_ADMIN],
    );
    return reply.code(200).send({ review: body.data.result });
  });

  /** Decyzja człowieka o konkretnej wiadomości do konkretnej firmy. Tylko dopisywana; niczego nie wysyła. */
  app.post<{ Params: { id: string } }>('/api/companies/:id/contact-approval', { preHandler }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    const body = approvalBodySchema.safeParse(request.body);
    if (!id.success || !body.success) return reply.code(400).send(errorBody('CONFIRM_REQUIRED', 'Decyzja wymaga potwierdzenia'));
    const company = await findCompany(pool, id.data);
    if (!company) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono firmy'));
    if (company.email === null) return reply.code(409).send(errorBody('SEND_BLOCKED', 'Firma nie ma adresu e-mail'));
    const { decision, message_type: type, content_hash: seen } = body.data;
    const message = await currentMessage(pool, type, settings);
    if (!message) return reply.code(409).send(errorBody('SEND_BLOCKED', 'Brak aktywnej treści tej wiadomości'));
    if (decision === 'approve') {
      if (seen !== message.contentHash) return reply.code(409).send(errorBody('APPROVAL_STALE', 'Treść zmieniła się; przejrzyj aktualną wersję'));
      if ((await reviewStatus(pool, type, message.contentHash)) !== 'PASS') {
        return reply.code(409).send(errorBody('REVIEW_REQUIRED', 'Najpierw Communication Review tej treści LINKARO'));
      }
    }
    const stored = decision === 'approve' ? 'approved' : decision === 'defer' ? 'deferred' : 'revoked';
    await pool.query(
      `INSERT INTO outreach_contact_approvals (company_id, email_norm, recipient_name, approved_by, decision, message_type, message_ref, content_hash)
       VALUES ($1, lower($2), $3, $4, $5, $6, $7, $8)`,
      [company.id, company.email, company.name, ACTOR_ADMIN, stored, type, message.messageRef, message.contentHash],
    );
    await pool.query(`INSERT INTO activity_log (actor, action, entity_id, details) VALUES ($1, $2, $3, $4)`, [
      ACTOR_ADMIN, `contact_${decision}`, company.id, JSON.stringify({ message_type: type, content_hash: message.contentHash }),
    ]);
    return reply.code(200).send({ decision });
  });

  app.get('/api/outreach/states', { preHandler }, async () => ({
    gates: await service.outreachGates(),
    auto: await service.isAutoEnabled(),
    unsubscribeConfigured: settings.publicApiBaseUrl !== null,
    items: await service.outreachStates(),
  }));

  /** „Nie kontaktuj”: trwała blokada firmy i adresu; wyszukiwanie i wzbogacanie jej nie zdejmują. */
  app.post<{ Params: { id: string } }>('/api/companies/:id/do-not-contact', { preHandler }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    const company = await findCompany(pool, id.data);
    if (!company) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono firmy'));
    await suppressContact(pool, { email: company.email, companyId: company.id, reason: 'manual_hold' });
    await pool.query(`INSERT INTO activity_log (actor, action, entity_id, details) VALUES ($1, 'do_not_contact', $2, '{}')`, [
      ACTOR_ADMIN,
      company.id,
    ]);
    return reply.code(200).send({ doNotContact: true });
  });

  app.get('/api/outreach/queue', { preHandler }, async () => ({ items: await service.plannedQueue() }));

  /** Ręczny wypis firmy (np. po odpowiedzi „Unsubscribe”): wykluczenie adresu i blokada kontaktu. Nie usuwa firmy. */
  app.post<{ Params: { id: string } }>('/api/companies/:id/unsubscribe', { preHandler }, async (request, reply) => {
    const id = uuid.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send(errorBody('INVALID_ID', 'Nieprawidłowy identyfikator'));
    const company = await findCompany(pool, id.data);
    if (!company) return reply.code(404).send(errorBody('NOT_FOUND', 'Nie znaleziono firmy'));
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await suppressContact(client, { email: company.email, companyId: company.id, reason: 'unsubscribed' });
      await client.query(
        `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', 'contact_unsubscribed_by_admin', $1, '{}')`,
        [company.id],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    return reply.code(200).send({ unsubscribed: true });
  });
}
