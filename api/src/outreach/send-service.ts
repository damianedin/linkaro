import { approvedSql, contentHashOf, reviewStatus, type MessageType } from './message-content.js';
import { outreachStatus, type OutreachStatus } from './outreach-state.js';
import { isUncertainDelivery } from './send-errors.js';
import { autoSpacingSeconds, describeContactWindow, isWithinContactWindow, nextContactWindow, planSlots } from './business-hours.js';
import type pg from 'pg';
import type { Transporter } from 'nodemailer';
import { existsSync, readFileSync } from 'node:fs';
import { audienceBlockers, audienceSql, AUDIENCE_LABEL } from './audience.js';
import { assertAddressedTo, BACKGROUND_CID, BACKGROUND_URL, LOGO_CID, NameCheckError } from './email-template.js';
import { MailConfigError, loadMailConfig, type MailConfig } from '../mail/config.js';
import { readSmtpPassword, SmtpSecretError } from '../mail/secret.js';
import { createSmtpTransport } from '../mail/transport.js';
import { sendApprovedEmail, SendBlockedError } from '../mail/send.js';
import { previewSendBlockers, sendReadinessBlockers, SEND_BLOCKER_LABEL, type SendBlocker } from './manual-send.js';
import { buildPreview, findCompany, unsubscribeUrlFor, type CompanyRow, type EmailImages, type MessageSettings, type PreviewResult } from './message-preview.js';
import { FOLLOWUP_TEMPLATE_CONTENT, type TemplateContent } from './template-content.js';
import { isPermanentRecipientError } from './send-errors.js';
import { readActiveTemplate, type TemplateVersion } from './template-store.js';
import { identityMatchSql } from './suppression-identity.js';

export type SendMode = 'manual' | 'auto';
export type SendKind = 'invitation' | 'followup';

export type SendOutcome =
  | { ok: true; messageId: string; email: string }
  | { ok: false; code: 'NOT_FOUND' | 'EMAIL_CHANNEL_UNAVAILABLE' | 'SEND_BLOCKED' | 'ALREADY_SENT' | 'SEND_FAILED'; message: string; blockers?: { code: SendBlocker; label: string }[] };

const EMAIL_UNAVAILABLE: SendOutcome = { ok: false, code: 'EMAIL_CHANNEL_UNAVAILABLE', message: 'Firma nie ma adresu e-mail – kanał e-mail jest niedostępny' };

/** Ostatnia próba AUTO MODE: komu i czy nazwa firmy przeszła kontrolę (widoczne w n8n). */
export interface AutoAttempt {
  at: string;
  companyId: string;
  companyName: string;
  email: string | null;
  sent: boolean;
  nameCheck: 'passed' | 'failed' | 'not_reached';
  kind: SendKind;
  message?: string;
}

export interface AutoSendState {
  enabled: boolean;
  sentToday: number;
  dailyLimit: number;
  intervalSeconds: number;
  /** Firmy, które AUTO MODE może jeszcze dostać (bez wysyłki, z e-mailem, bez blokad). */
  remaining: number;
  blockers: { code: SendBlocker; label: string }[];
  /** Firmy czekające na zaproszenie, do których automat nie napisze (nie spółka lub prywatna skrzynka). */
  manualOnly: number;
  followup: FollowupState;
}

export interface FollowupState {
  enabled: boolean;
  /** Firmy, którym należy się przypomnienie teraz. */
  due: number;
  delayDays: number;
  /** Czy skrzynka info@ przekazuje pocztę (bez tego nie wiemy, kto odpisał lub się wypisał). */
  inboxConnected: boolean;
}

type Env = Record<string, string | undefined>;
type TransportFactory = (config: MailConfig, password: string) => Pick<Transporter, 'sendMail'>;

export interface SendServiceOptions {
  pool: pg.Pool;
  env: Env;
  settings: MessageSettings;
  /** Plik PNG z logo do osadzenia w wiadomości (cid:). */
  logoPath: string | null;
  /** Plik JPEG z tłem wiadomości (cid:). Brak pliku = jednolite granatowe tło. */
  backgroundPath?: string | null;
  createTransport?: TransportFactory;
  readPassword?: (file: string) => string;
  log?: { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
  /** Zegar (testy); domyślnie bieżący czas. */
  now?: () => Date;
}

const AUTO_LOCK_KEY = 'outreach_auto_send';

const MAX_FAILED_ATTEMPTS = 3;
const AUTO_PAUSE_AFTER_FAILURES = 3;
const DEFAULT_DAILY_LIMIT = 50;
const DEFAULT_INTERVAL_SECONDS = 90;
export const FOLLOWUP_DELAY_DAYS = 7;
const INBOX_FRESH_DAYS = 7;

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= max ? value : fallback;
}

type InlineImage = { cid: string; filename: string; content: Buffer; contentType: 'image/png' | 'image/jpeg' };

/** Obraz osadzany w wiadomości: czytany z dysku raz, leniwie; brak pliku nie blokuje wysyłki. */
class EmailAsset {
  private buffer: Buffer | null | undefined;

  constructor(
    private readonly path: string | null,
    private readonly cid: string,
    private readonly filename: string,
    private readonly contentType: InlineImage['contentType'],
  ) {}

  private read(): Buffer | null {
    if (this.buffer === undefined) {
      try {
        this.buffer = this.path ? readFileSync(this.path) : null;
      } catch {
        this.buffer = null;
      }
    }
    return this.buffer;
  }

  dataUri(): string | undefined {
    const content = this.read();
    return content ? `data:${this.contentType};base64,${content.toString('base64')}` : undefined;
  }

  cidSrc(): string | undefined {
    return this.read() ? `cid:${this.cid}` : undefined;
  }

  attachment(): InlineImage | null {
    const content = this.read();
    return content ? { cid: this.cid, filename: this.filename, content, contentType: this.contentType } : null;
  }
}

function compactImages(logoSrc: string | undefined, backgroundSrc: string | undefined): EmailImages {
  return { ...(logoSrc ? { logoSrc } : {}), ...(backgroundSrc ? { backgroundSrc } : {}) };
}

const labelled = (blockers: SendBlocker[]) => blockers.map((code) => ({ code, label: SEND_BLOCKER_LABEL[code] }));

/** Wspólne warunki wiadomości: adres, potwierdzenie, brak blokad i wypisu, niezarejestrowana. */
const contactable = (a: string) => `
   AND ${a}.email IS NOT NULL
   AND ${a}.source_code <> 'fixture'
   AND ${a}.status = 'approved'
   AND ${a}.verification_status = 'verified'
   AND NOT ${a}.contact_hold
   AND NOT EXISTS (SELECT 1 FROM contact_suppressions s WHERE s.company_id = ${a}.id OR s.email_norm = lower(${a}.email))
   AND NOT EXISTS (SELECT 1 FROM company_registrations r WHERE r.company_id = ${a}.id)
   AND NOT ${identityMatchSql(`${a}.`)}
   AND NOT EXISTS (SELECT 1 FROM outreach_opportunity_closures oc WHERE oc.company_id = ${a}.id)`;

const NOT_INVITED = `
   AND NOT EXISTS (SELECT 1 FROM outreach_sends o WHERE o.company_id = c.id AND o.status IN ('sending', 'sent'))
   AND (SELECT count(*) FROM outreach_sends f WHERE f.company_id = c.id AND f.status = 'failed') < ${MAX_FAILED_ATTEMPTS}`;

/** Zgoda człowieka na kontakt z tą firmą pod tym adresem (migracja 027). */

export interface OutreachStateRow {
  companyId: string; name: string; companyNumber: string | null; channel: 'EMAIL' | 'NONE'; status: OutreachStatus;
  contactReady: boolean; channelEligible: boolean; approval: 'approved' | 'deferred' | 'stale' | null; approvedAt: string | null; plannedAt: string | null;
  followupDue: boolean; followupApproval: 'approved' | 'deferred' | 'stale' | null;
}

interface StateQueryRow {
  id: string; name: string; email: string | null; company_number: string | null; contact_ready: boolean; suppressed: boolean; replied: boolean;
  send_status: 'sending' | 'sent' | 'failed' | null; send_error: string | null; send_age: string | null; failed: number;
  decision: string | null; approved_at: string | null; hash: string | null; approved_email: string | null; approved_name: string | null;
  f_decision: string | null; f_hash: string | null; f_email: string | null; f_name: string | null; followup_due: boolean;
}


/** Firmy, które AUTO MODE może zaprosić. */
const ELIGIBLE_SQL = `
  FROM companies c
 WHERE ${audienceSql('c')}${contactable('c')}${NOT_INVITED}`;

/** Zaproszone co najmniej 7 dni temu, bez odpowiedzi, wypisu, zwrotu i bez wcześniejszego przypomnienia. */
const followupFrom = (a: string) => `
  FROM companies ${a}
  JOIN outreach_sends i ON i.company_id = ${a}.id AND i.status = 'sent' AND lower(i.recipient_email) = lower(${a}.email)
 WHERE i.sent_at <= now() - interval '${FOLLOWUP_DELAY_DAYS} days'${contactable(a)}
   AND NOT EXISTS (SELECT 1 FROM inbox_messages m WHERE m.company_id = ${a}.id AND m.kind IN ('reply', 'unsubscribe', 'bounce'))
   AND NOT EXISTS (SELECT 1 FROM outreach_opportunity_closures oc WHERE oc.company_id = ${a}.id)
   AND NOT EXISTS (SELECT 1 FROM outreach_followups u WHERE u.company_id = ${a}.id AND u.status IN ('sending', 'sent'))
   AND (SELECT count(*) FROM outreach_followups u WHERE u.company_id = ${a}.id AND u.status = 'failed') < ${MAX_FAILED_ATTEMPTS}`;

/** Przypomnienie ręczne: wszystkie firmy spełniające warunki. AUTO MODE dodatkowo tylko spółki. */
const FOLLOWUP_SQL = followupFrom('c');
const AUTO_FOLLOWUP_SQL = `${FOLLOWUP_SQL} AND ${audienceSql('c')}`;

/** Dla listy firm: czy przy tej firmie można teraz ręcznie wysłać przypomnienie. */
export const followupDueSql = (outer: string): string => `EXISTS (SELECT 1 ${followupFrom('fd')} AND fd.id = ${outer}.id)`;

const STATE_SQL = `
SELECT c.id, c.name, c.email, c.company_number,
       (c.email IS NOT NULL AND c.status = 'approved' AND c.verification_status = 'verified' AND c.source_code <> 'fixture') AS contact_ready,
       (c.contact_hold OR EXISTS (SELECT 1 FROM contact_suppressions s WHERE s.company_id = c.id OR s.email_norm = lower(c.email)) OR ${identityMatchSql('c.')}) AS suppressed,
       EXISTS (SELECT 1 FROM inbox_messages m WHERE m.company_id = c.id AND m.kind = 'reply') AS replied,
       o.status AS send_status, o.error AS send_error, extract(epoch FROM now() - o.created_at) / 60 AS send_age,
       (SELECT count(*)::int FROM outreach_sends f WHERE f.company_id = c.id AND f.status = 'failed') AS failed,
       p.decision, p.approved_at, p.content_hash AS hash, p.email_norm AS approved_email, p.recipient_name AS approved_name,
       q.decision AS f_decision, q.content_hash AS f_hash, q.email_norm AS f_email, q.recipient_name AS f_name,
       ${followupDueSql('c')} AS followup_due
  FROM companies c
  LEFT JOIN outreach_sends o ON o.company_id = c.id AND o.status IN ('sending', 'sent')
  LEFT JOIN LATERAL (SELECT * FROM outreach_contact_approvals x WHERE x.company_id = c.id AND x.message_type = 'invitation' ORDER BY x.id DESC LIMIT 1) p ON true
  LEFT JOIN LATERAL (SELECT * FROM outreach_contact_approvals y WHERE y.company_id = c.id AND y.message_type = 'followup' ORDER BY y.id DESC LIMIT 1) q ON true
 WHERE c.email IS NOT NULL OR c.contact_hold
 ORDER BY c.name, c.id`;

/** Wszystkie wysyłki (zaproszenia i przypomnienia) do limitu dziennego, odstępu i wstrzymania po błędach. */
const ALL_SENDS = `(SELECT mode, status, created_at FROM outreach_sends
   UNION ALL SELECT mode, status, created_at FROM outreach_followups) AS s`;

/**
 * Jedyna droga wysyłki zaproszeń: ręcznie (przycisk przy firmie) i AUTO MODE (harmonogram w API).
 * Przed każdą wiadomością: bramka prawna, SMTP, aktywny szablon, kwalifikacja firmy, rezerwacja w outreach_sends
 * (unikalny indeks gwarantuje najwyżej jedną wiadomość na firmę, także przy równoległych kliknięciach).
 */
export class OutreachSendService {
  readonly dailyLimit: number;
  readonly intervalSeconds: number;
  private readonly pool: pg.Pool;
  private readonly env: Env;
  private readonly settings: MessageSettings;
  private readonly logo: EmailAsset;
  private readonly background: EmailAsset;
  private readonly createTransport: TransportFactory;
  private readonly readPassword: (file: string) => string;
  private readonly log: NonNullable<SendServiceOptions['log']>;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private lastAuto: AutoAttempt | null = null;
  private ticking = false;

  constructor(options: SendServiceOptions) {
    this.pool = options.pool;
    this.env = options.env;
    this.settings = options.settings;
    this.logo = new EmailAsset(options.logoPath, LOGO_CID, 'linkaro-logo.png', 'image/png');
    this.background = new EmailAsset(options.backgroundPath ?? null, BACKGROUND_CID, 'linkaro-background.jpg', 'image/jpeg');
    this.createTransport = options.createTransport ?? createSmtpTransport;
    this.readPassword = options.readPassword ?? ((file) => readSmtpPassword(file));
    this.log = options.log ?? { info: () => undefined, error: () => undefined };
    this.now = options.now ?? (() => new Date());
    this.dailyLimit = positiveInt(options.env.AUTO_SEND_DAILY_LIMIT, DEFAULT_DAILY_LIMIT, 1000);
    this.intervalSeconds = positiveInt(options.env.AUTO_SEND_INTERVAL_SECONDS, DEFAULT_INTERVAL_SECONDS, 3600);
  }

  /** Obrazy jako data: URI do podglądu w panelu (CSP panelu nie wpuszcza zdalnych obrazów). */
  previewImages(): EmailImages {
    return compactImages(this.logo.dataUri(), this.background.dataUri());
  }

  /** Wysyłka: logo w załączniku (widoczne przy blokadzie obrazów), tło z linkaro.co.uk (Gmail, Apple Mail, Outlook). */
  private sendImages(): EmailImages {
    return compactImages(this.logo.cidSrc(), BACKGROUND_URL);
  }

  /**
   * Dwie bramki celowo bez przycisku i bez API: włącza je tylko osobna, świadoma zmiana w app_settings.
   * outreach_master = {"enabled": true}; outreach_compliance = {"reviewer": "…", "reviewed_at": "…", "policy_ref": "…"}.
   */
  async outreachGates(): Promise<{ outreachEnabled: boolean; complianceReviewed: boolean; complianceRecorded?: boolean }> {
    const { rows } = await this.pool.query<{ key: string; value: Record<string, unknown> }>(
      `SELECT key, value FROM app_settings WHERE key IN ('outreach_master', 'outreach_compliance')`,
    );
    const value = (key: string) => rows.find((row) => row.key === key)?.value ?? {};
    const review = value('outreach_compliance');
    const recorded = ['reviewer', 'reviewed_at', 'policy_ref'].every((field) => typeof review[field] === 'string' && review[field] !== '');
    return {
      outreachEnabled: value('outreach_master').enabled === true,
      // Zapis „tylko Tidyrow” (linkaro = false) nie otwiera wysyłek LINKARO.
      complianceReviewed: recorded && review.linkaro !== false,
      complianceRecorded: recorded,
    };
  }

  async readiness(): Promise<{ config: MailConfig | null; template: TemplateVersion | null; blockers: SendBlocker[] }> {
    let config: MailConfig | null = null;
    try {
      config = loadMailConfig(this.env);
    } catch (error) {
      if (!(error instanceof MailConfigError)) throw error;
    }
    const template = await readActiveTemplate(this.pool);
    const gates = await this.outreachGates();
    const blockers = sendReadinessBlockers({
      ...gates,
      legalRulesApproved: this.env.LEGAL_RULES_APPROVED === 'true',
      smtpConfigured: config !== null,
      smtpSecretPresent: config !== null && existsSync(config.passwordFile),
      // Wypis działa przez e-mail, gdy brak publicznego URL, więc nie blokuje wysyłki.
      publicUrlSet: true,
      hasActiveTemplate: template !== null,
    });
    return { config, template, blockers };
  }

  /** Poza godzinami kontaktu nic nie wychodzi, ani ręcznie, ani automatycznie. */
  private closedOutcome(): SendOutcome | null {
    const at = this.now();
    if (isWithinContactWindow(at)) return null;
    const next = describeContactWindow(nextContactWindow(at));
    return { ok: false, code: 'SEND_BLOCKED', message: `Poza godzinami kontaktu. Najbliższe okno: ${next} (czas londyński).` };
  }

  /** Communication Review i zgoda człowieka na dokładnie tę treść; null = można. */
  private async messageGate(company: CompanyRow, type: MessageType, content: TemplateContent): Promise<string | null> {
    const hash = contentHashOf(content, this.settings.registerUrl);
    if ((await reviewStatus(this.pool, type, hash)) !== 'PASS') return 'Brak Communication Review PASS dla tej treści LINKARO';
    const latest = await this.pool.query<{ decision: string; content_hash: string; email_norm: string; recipient_name: string }>(
      `SELECT decision, content_hash, email_norm, recipient_name FROM outreach_contact_approvals
        WHERE company_id = $1 AND message_type = $2 ORDER BY id DESC LIMIT 1`,
      [company.id, type],
    );
    const approval = latest.rows[0];
    if (!approval || approval.decision !== 'approved') return 'Brak zgody na tę wiadomość do tej firmy';
    if (approval.content_hash !== hash || approval.email_norm !== company.email?.toLowerCase() || approval.recipient_name !== company.name) {
      return 'APPROVAL_STALE: treść, adres albo nazwa firmy zmieniły się po zgodzie';
    }
    return null;
  }

  /** Filtr automatu: tylko firmy ze zgodą i review dla aktualnej treści danego typu. */
  private async eligibleSql(): Promise<{ invitation: string; followup: string }> {
    const template = await readActiveTemplate(this.pool);
    const hash = template ? contentHashOf(template.content, this.settings.registerUrl) : '0'.repeat(64);
    return {
      invitation: ELIGIBLE_SQL + approvedSql('c', 'invitation', hash),
      followup: AUTO_FOLLOWUP_SQL + approvedSql('c', 'followup', contentHashOf(FOLLOWUP_TEMPLATE_CONTENT, this.settings.registerUrl)),
    };
  }

  async sendToCompany(companyId: string, mode: SendMode): Promise<SendOutcome> {
    const closed = this.closedOutcome();
    if (closed) return closed;
    const company = await findCompany(this.pool, companyId);
    if (!company) return { ok: false, code: 'NOT_FOUND', message: 'Nie znaleziono firmy' };
    if (company.email === null) return EMAIL_UNAVAILABLE;

    const { config, template, blockers } = await this.readiness();
    if (blockers.length > 0 || config === null || template === null) {
      return { ok: false, code: 'SEND_BLOCKED', message: 'Wysyłka jest zablokowana', blockers: labelled(blockers) };
    }
    const registered = await this.pool.query('SELECT 1 FROM company_registrations WHERE company_id = $1', [company.id]);
    if ((registered.rowCount ?? 0) > 0) {
      return { ok: false, code: 'SEND_BLOCKED', message: 'Ta firma jest już zarejestrowana na linkaro.co.uk' };
    }
    {
      const audience = audienceBlockers({ name: company.name, email: company.email, companyNumber: company.company_number ?? null });
      if (audience.length > 0) {
        return { ok: false, code: 'SEND_BLOCKED', message: `COMPLIANCE REVIEW REQUIRED: ${audience.map((code) => AUDIENCE_LABEL[code]).join(', ')}` };
      }
    }
    const gate = await this.messageGate(company, 'invitation', template.content);
    if (gate) return { ok: false, code: 'SEND_BLOCKED', message: gate };
    const preview = await buildPreview(this.pool, company, this.settings, template, this.sendImages());
    const companyBlockers = previewSendBlockers({
      eligible: preview.eligibility.eligible,
      missingSettings: preview.missingSettings,
      templateDraft: false,
    });
    if (companyBlockers.length > 0 || company.email === null) {
      const reasons = preview.eligibility.blockers.map((blocker) => blocker.label).join(', ');
      return {
        ok: false,
        code: 'SEND_BLOCKED',
        message: reasons ? `Ta firma nie może dostać wiadomości: ${reasons}` : 'Ta firma nie może dostać wiadomości',
        blockers: labelled(companyBlockers),
      };
    }

    return this.deliver(company, config, template, preview, mode, 'invitation');
  }

  /** Jedno przypomnienie na firmę (ręcznie lub z AUTO MODE), tylko gdy nadal spełnia wszystkie warunki. */
  async sendFollowup(companyId: string, mode: SendMode = 'auto'): Promise<SendOutcome> {
    const closed = this.closedOutcome();
    if (closed) return closed;
    const company = await findCompany(this.pool, companyId);
    if (!company) return { ok: false, code: 'NOT_FOUND', message: 'Nie znaleziono firmy' };
    if (company.email === null) return EMAIL_UNAVAILABLE;
    const due = await this.pool.query(`SELECT 1 ${AUTO_FOLLOWUP_SQL} AND c.id = $1`, [companyId]);
    const { config, template, blockers } = await this.readiness();
    if ((due.rowCount ?? 0) === 0 || blockers.length > 0 || config === null || template === null) {
      return { ok: false, code: 'SEND_BLOCKED', message: 'Przypomnienie nie przysługuje tej firmie', blockers: labelled(blockers) };
    }
    const reminder = { versionNo: template.versionNo, content: FOLLOWUP_TEMPLATE_CONTENT };
    const preview = await buildPreview(this.pool, company, this.settings, { ...template, ...reminder }, this.sendImages());
    const gate = await this.messageGate(company, 'followup', reminder.content);
    if (gate) return { ok: false, code: 'SEND_BLOCKED', message: gate };
    return this.deliver(company, config, reminder, preview, mode, 'followup');
  }

  /** Podgląd przypomnienia dla firmy (do akceptacji treści przed włączeniem). */
  async followupPreview(company: CompanyRow): Promise<PreviewResult | null> {
    const template = await readActiveTemplate(this.pool);
    if (!template) return null;
    return buildPreview(this.pool, company, this.settings, { ...template, content: FOLLOWUP_TEMPLATE_CONTENT }, this.previewImages());
  }

  /** Rezerwacja (unikalny indeks), kontrola nazwy adresata, SMTP i zapis wyniku. */
  private async deliver(
    company: CompanyRow,
    config: MailConfig,
    template: { versionNo: number; content: TemplateContent },
    preview: PreviewResult,
    mode: SendMode,
    kind: SendKind,
  ): Promise<SendOutcome> {
    if (company.email === null) return { ok: false, code: 'SEND_BLOCKED', message: 'Firma nie ma adresu e-mail' };
    const followup = kind === 'followup';
    const table = followup ? 'outreach_followups' : 'outreach_sends';
    const claim = followup
      ? await this.pool.query<{ id: string }>(
          `INSERT INTO outreach_followups (company_id, recipient_email, mode, content_hash, invitation_id)
           VALUES ($1, $2, $3, $4, (SELECT id FROM outreach_sends WHERE company_id = $1 AND status = 'sent' ORDER BY sent_at DESC LIMIT 1))
           ON CONFLICT DO NOTHING RETURNING id`,
          [company.id, company.email, mode, contentHashOf(template.content, this.settings.registerUrl)],
        )
      : await this.pool.query<{ id: string }>(
          `INSERT INTO outreach_sends (company_id, recipient_email, mode, template_version_no, content_hash)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [company.id, company.email, mode, template.versionNo, contentHashOf(template.content, this.settings.registerUrl)],
        );
    const sendId = claim.rows[0]?.id;
    if (!sendId) {
      const what = followup ? 'przypomnienie' : 'zaproszenie';
      return { ok: false, code: 'ALREADY_SENT', message: `Ta firma już dostała ${what} (albo wysyłka właśnie trwa)` };
    }

    let delivered: string | null = null;
    try {
      // Każdy mail, ręczny i AUTO MODE, przechodzi kontrolę nazwy adresata tuż przed oddaniem do SMTP.
      assertAddressedTo(preview.email, company.name, template.content);
      const transport = this.createTransport(config, this.readPassword(config.passwordFile));
      // Przypomnienie trafia do tego samego wątku co zaproszenie LINKARO.
      const thread = followup
        ? (await this.pool.query<{ message_id: string | null }>(`SELECT i.message_id FROM outreach_followups f JOIN outreach_sends i ON i.id = f.invitation_id WHERE f.id = $1`, [sendId])).rows[0]?.message_id
        : null;
      // Tożsamość firmy (także po zmianie e-maila lub z innego kanału) blokuje ręczną wysyłkę tak samo jak automatyczną.
      const identityBlocked = (await this.pool.query<{ blocked: boolean }>(`SELECT ${identityMatchSql('c.')} AS blocked FROM companies c WHERE c.id = $1`, [company.id])).rows[0]?.blocked === true;
      const result = await sendApprovedEmail(config, transport, {
        to: company.email,
        subject: preview.email.subject,
        html: preview.email.html,
        text: preview.email.text,
        approvedBy: mode === 'auto' ? 'admin (AUTO MODE)' : 'admin',
        ...(thread ? { inReplyTo: thread } : {}),
        eligibility: { suppressed: identityBlocked, contactHold: company.contact_hold, emailVerified: true },
        inlineImages: [this.logo.attachment()].filter((image) => image !== null),
        listUnsubscribe: unsubscribeUrlFor(this.settings, company.unsubscribe_token),
      });
      delivered = result.messageId;
      await this.pool.query(
        `UPDATE ${table} SET status = 'sent', sent_at = now(), message_id = $2 WHERE id = $1`,
        [sendId, result.messageId.slice(0, 300)],
      );
      await this.pool.query(
        `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', $1, $2, $3)`,
        [followup ? 'followup_email_sent' : mode === 'auto' ? 'auto_email_sent' : 'manual_email_sent', company.id, JSON.stringify({ messageId: result.messageId, templateVersionNo: template.versionNo, sendId, mode })],
      );
      return { ok: true, messageId: result.messageId, email: company.email };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'nieznany błąd';
      if (delivered !== null) {
        // Serwer przyjął wiadomość: rekord nie wraca do ponowienia, choćby zapis się nie udał.
        this.log.error({ err: message, companyId: company.id, sendId }, 'outreach email sent but bookkeeping failed');
        return { ok: true, messageId: delivered, email: company.email };
      }
      if (isUncertainDelivery(error)) {
        // Nie wiadomo, czy serwer przyjął wiadomość: zostaje „sending” (blokuje ponowienie) do ręcznego przeglądu.
        await this.pool.query(`UPDATE ${table} SET error = $2 WHERE id = $1`, [sendId, `NIEPEWNE: ${message}`.slice(0, 500)]);
        this.log.error({ err: message, companyId: company.id, sendId }, 'outreach delivery uncertain; no automatic retry');
        return { ok: false, code: 'SEND_FAILED', message: 'Nie wiadomo, czy wiadomość wyszła. Nie będzie ponowiona automatycznie.' };
      }
      await this.pool.query(`UPDATE ${table} SET status = 'failed', error = $2 WHERE id = $1`, [sendId, message.slice(0, 500)]);
      if (isPermanentRecipientError(message)) {
        // Adres nie istnieje lub nie ma poczty: blokujemy go na stałe, żeby AUTO MODE nie ponawiał wysyłki.
        await this.pool.query(
          // Tylko ten adres (company_id NULL): zwrot jednego adresu nie blokuje firmy ani jej innych adresów.
          `INSERT INTO contact_suppressions (email_norm, company_id, reason) VALUES (lower($1), NULL, 'bounce') ON CONFLICT (email_norm) DO NOTHING`,
          [company.email],
        );
        this.log.info({ companyId: company.id, mode }, 'outreach recipient rejected permanently; address suppressed');
        return { ok: false, code: 'SEND_FAILED', message: 'Adres odbiorcy został odrzucony przez serwer poczty i zablokowany.' };
      }
      if (error instanceof NameCheckError) {
        await this.pool.query(
          `INSERT INTO activity_log (actor, action, entity_id, details) VALUES ('admin', 'email_name_check_failed', $1, $2)`,
          [company.id, JSON.stringify({ mode, sendId, reason: message.slice(0, 300) })],
        );
        this.log.error({ companyId: company.id, mode }, 'outreach email blocked by company name check');
        return { ok: false, code: 'SEND_BLOCKED', message: 'Mail wstrzymany: nazwa firmy w treści nie zgadza się z adresatem.' };
      }
      if (error instanceof SendBlockedError || error instanceof MailConfigError || error instanceof SmtpSecretError) {
        return { ok: false, code: 'SEND_BLOCKED', message };
      }
      this.log.error({ err: message, companyId: company.id, mode }, 'outreach email send failed');
      return { ok: false, code: 'SEND_FAILED', message: 'Wysyłka nie powiodła się (serwer poczty). Szczegóły są w logach serwera.' };
    }
  }

  // ---- AUTO MODE ----

  async isAutoEnabled(): Promise<boolean> {
    const result = await this.pool.query<{ enabled: boolean }>(
      `SELECT coalesce((value->>'enabled')::boolean, false) AS enabled FROM app_settings WHERE key = 'auto_send'`,
    );
    return result.rows[0]?.enabled ?? false;
  }

  async setAutoEnabled(enabled: boolean, actor: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('auto_send', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ enabled })],
    );
    await this.pool.query(
      `INSERT INTO activity_log (actor, action, details) VALUES ($1, $2, '{}')`,
      [actor, enabled ? 'auto_send_enabled' : 'auto_send_disabled'],
    );
  }

  private async sentToday(): Promise<number> {
    const result = await this.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${ALL_SENDS}
        WHERE status IN ('sending', 'sent') AND created_at >= date_trunc('day', now(), 'Europe/London')`,
    );
    return result.rows[0]?.n ?? 0;
  }

  async isInboxConnected(): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM app_settings WHERE key = 'inbox_heartbeat' AND updated_at > now() - make_interval(days => $1)`,
      [INBOX_FRESH_DAYS],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async isFollowupEnabled(): Promise<boolean> {
    const result = await this.pool.query<{ enabled: boolean }>(
      `SELECT coalesce((value->>'enabled')::boolean, false) AS enabled FROM app_settings WHERE key = 'followup'`,
    );
    return result.rows[0]?.enabled ?? false;
  }

  async setFollowupEnabled(enabled: boolean, actor: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('followup', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify({ enabled })],
    );
    await this.pool.query(`INSERT INTO activity_log (actor, action, details) VALUES ($1, $2, '{}')`, [
      actor,
      enabled ? 'followup_enabled' : 'followup_disabled',
    ]);
  }

  async autoState(): Promise<AutoSendState> {
    const sql = await this.eligibleSql();
    const [enabled, sentToday, remaining, readiness, manualOnly, followupEnabled, due, inboxConnected] = await Promise.all([
      this.isAutoEnabled(),
      this.sentToday(),
      this.pool.query<{ n: number }>(`SELECT count(*)::int AS n ${sql.invitation}`),
      this.readiness(),
      this.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM companies c WHERE NOT (${audienceSql('c')})${contactable('c')}${NOT_INVITED}`,
      ),
      this.isFollowupEnabled(),
      this.pool.query<{ n: number }>(`SELECT count(*)::int AS n ${sql.followup}`),
      this.isInboxConnected(),
    ]);
    return {
      enabled,
      sentToday,
      dailyLimit: this.dailyLimit,
      intervalSeconds: this.intervalSeconds,
      remaining: remaining.rows[0]?.n ?? 0,
      blockers: labelled(readiness.blockers),
      manualOnly: manualOnly.rows[0]?.n ?? 0,
      followup: { enabled: followupEnabled, due: due.rows[0]?.n ?? 0, delayDays: FOLLOWUP_DELAY_DAYS, inboxConnected },
    };
  }

  /** Jeden krok AUTO MODE: najwyżej jedna wiadomość. Blokada doradcza chroni przed równoległym wysyłaniem. */
  async autoTick(): Promise<'disabled' | 'closed' | 'busy' | 'wait' | 'limit' | 'blocked' | 'empty' | 'sent' | 'failed'> {
    if (this.ticking) return 'busy';
    this.ticking = true;
    let client: pg.PoolClient | null = null;
    let locked = false;
    try {
      client = await this.pool.connect();
      const lock = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [AUTO_LOCK_KEY]);
      locked = lock.rows[0]?.ok === true;
      if (!locked) return 'busy';
      if (!(await this.isAutoEnabled())) return 'disabled';
      if (!isWithinContactWindow(this.now())) return 'closed';
      if ((await this.sentToday()) >= this.dailyLimit) return 'limit';
      const { blockers } = await this.readiness();
      if (blockers.length > 0) return 'blocked';

      // Odstęp między mailami pilnuje API, niezależnie od tego, jak często woła je n8n.
      const recent = await this.pool.query(
        `SELECT 1 FROM ${ALL_SENDS} WHERE mode = 'auto' AND status IN ('sending', 'sent') AND created_at > now() - make_interval(secs => $1) LIMIT 1`,
        [Math.max(autoSpacingSeconds(this.intervalSeconds, this.dailyLimit) - 5, 1)],
      );
      if ((recent.rowCount ?? 0) > 0) return 'wait';

      const sql = await this.eligibleSql();
      // Przypomnienia tylko przy działającej skrzynce: inaczej mogłyby trafić do kogoś, kto już odpisał.
      type Next = { id: string; name: string; email: string | null };
      let kind: SendKind = 'invitation';
      let company: Next | undefined;
      if ((await this.isFollowupEnabled()) && (await this.isInboxConnected())) {
        company = (await this.pool.query<Next>(`SELECT c.id, c.name, c.email ${sql.followup} ORDER BY i.sent_at, c.id LIMIT 1`)).rows[0];
        if (company) kind = 'followup';
      }
      company ??= (await this.pool.query<Next>(`SELECT c.id, c.name, c.email ${sql.invitation} ORDER BY c.name, c.id LIMIT 1`)).rows[0];
      if (!company) return 'empty';
      const companyId = company.id;

      const outcome = kind === 'followup' ? await this.sendFollowup(companyId) : await this.sendToCompany(companyId, 'auto');
      const nameFailed = !outcome.ok && outcome.message.startsWith('Mail wstrzymany: nazwa firmy');
      this.lastAuto = {
        at: new Date().toISOString(),
        companyId,
        companyName: company.name,
        email: company.email,
        sent: outcome.ok,
        kind,
        nameCheck: nameFailed ? 'failed' : outcome.ok || outcome.code === 'SEND_FAILED' ? 'passed' : 'not_reached',
        ...(outcome.ok ? {} : { message: outcome.message }),
      };
      if (outcome.ok) {
        this.log.info({ companyId }, 'AUTO MODE: wysłano zaproszenie');
        return 'sent';
      }
      await this.pauseAfterRepeatedFailures();
      return 'failed';
    } finally {
      if (client) {
        if (locked) await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [AUTO_LOCK_KEY]).catch(() => undefined);
        client.release();
      }
      this.ticking = false;
    }
  }

  /** Kolejne błędy serwera poczty wyłączają AUTO MODE, żeby nie zasypać kolejki błędami (np. złe hasło SMTP). */
  private async pauseAfterRepeatedFailures(): Promise<void> {
    // Trwałe błędy adresu pomijamy: to wina adresu, nie serwera poczty.
    const recent = await this.pool.query<{ status: string; error: string | null }>(
      `SELECT status, error FROM (
         SELECT mode, status, error, created_at FROM outreach_sends
         UNION ALL SELECT mode, status, error, created_at FROM outreach_followups
       ) AS s WHERE mode = 'auto' ORDER BY created_at DESC LIMIT ${AUTO_PAUSE_AFTER_FAILURES * 4}`,
    );
    // Niepewna wysyłka (zostaje „sending”) liczy się jak błąd serwera: trzy z rzędu zatrzymują automat.
    const serverRows = recent.rows
      .filter((row) => !(row.error !== null && isPermanentRecipientError(row.error)))
      .slice(0, AUTO_PAUSE_AFTER_FAILURES);
    if (serverRows.length === AUTO_PAUSE_AFTER_FAILURES && serverRows.every((row) => row.status === 'failed' || (row.status === 'sending' && row.error?.startsWith('NIEPEWNE')))) {
      await this.setAutoEnabled(false, 'system');
      this.log.error({}, 'AUTO MODE wyłączony po kolejnych błędach wysyłki');
    }
  }

  /** Stan kontaktu dla każdej firmy z adresem lub blokadą (tylko odczyt, dla panelu i Company 360). */
  async outreachStates(): Promise<OutreachStateRow[]> {
    const [{ rows }, gates, auto, readiness] = await Promise.all([
      this.pool.query<StateQueryRow>(STATE_SQL),
      this.outreachGates(),
      this.isAutoEnabled(),
      this.readiness(),
    ]);
    const open = gates.outreachEnabled && gates.complianceReviewed && readiness.blockers.length === 0;
    const template = await readActiveTemplate(this.pool);
    const hashes = {
      invitation: template ? contentHashOf(template.content, this.settings.registerUrl) : null,
      followup: contentHashOf(FOLLOWUP_TEMPLATE_CONTENT, this.settings.registerUrl),
    };
    const approvalOf = (row: StateQueryRow, type: MessageType): 'approved' | 'deferred' | 'stale' | null => {
      const decision = type === 'invitation' ? row.decision : row.f_decision;
      if (decision === 'deferred') return 'deferred';
      if (decision !== 'approved') return null;
      const same = (type === 'invitation' ? row.hash : row.f_hash) === hashes[type]
        && (type === 'invitation' ? row.approved_email : row.f_email) === row.email?.toLowerCase()
        && (type === 'invitation' ? row.approved_name : row.f_name) === row.name;
      return same ? 'approved' : 'stale';
    };
    return rows.map((row) => {
      const channelEligible = row.email !== null && audienceBlockers({ name: row.name, email: row.email, companyNumber: row.company_number }).length === 0;
      const status = outreachStatus({
        suppressed: row.suppressed,
        replied: row.replied,
        send: row.send_status ? { status: row.send_status, error: row.send_error, ageMinutes: Number(row.send_age ?? 0) } : null,
        failedAttempts: row.failed,
        contactReady: row.contact_ready,
        channelEligible,
        approval: approvalOf(row, 'invitation'),
        gatesOpen: open,
        autoEnabled: auto,
      });
      return {
        companyId: row.id, name: row.name, companyNumber: row.company_number, channel: row.email ? 'EMAIL' : 'NONE', status,
        contactReady: row.contact_ready, channelEligible, approval: approvalOf(row, 'invitation'), approvedAt: row.approved_at,
        followupDue: row.followup_due, followupApproval: approvalOf(row, 'followup'),
        plannedAt: status === 'SCHEDULED' ? nextContactWindow(this.now()).toISOString() : null,
      };
    });
  }

  /** Kolejka automatu (tylko odczyt): zatwierdzone firmy z planowanym terminem. Niczego nie rezerwuje. */
  async plannedQueue(): Promise<Array<{ companyId: string; name: string; plannedAt: string }>> {
    const rows = await this.pool.query<{ id: string; name: string }>(`SELECT c.id, c.name ${(await this.eligibleSql()).invitation} ORDER BY c.name, c.id LIMIT 200`);
    const slots = planSlots(
      rows.rows.length,
      this.now(),
      autoSpacingSeconds(this.intervalSeconds, this.dailyLimit),
      this.dailyLimit,
      await this.sentToday(),
    );
    return rows.rows.map((row, i) => ({ companyId: row.id, name: row.name, plannedAt: slots[i]!.toISOString() }));
  }

  lastAutoAttempt(): AutoAttempt | null {
    return this.lastAuto;
  }

  startAutoScheduler(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.autoTick().catch((error: unknown) => {
        this.log.error({ err: error instanceof Error ? error.message : String(error) }, 'AUTO MODE: błąd kroku');
      });
    }, this.intervalSeconds * 1000);
    this.timer.unref();
  }

  stopAutoScheduler(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
