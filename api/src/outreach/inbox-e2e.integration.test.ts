import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import pg from 'pg';
import type { FetchResult, PageFetcher } from '../enrichment/fetcher.js';
import { registerAutomationRoutes } from './automation-routes.js';
import type { InboundMail } from './inbox-classify.js';
import { approveDraft, companyTimeline } from './inbox-view.js';
import { inboundMailSchema, processInboundMail } from './inbox-service.js';
import { cleanupExpiredInboxContent } from './inbox-retention.js';
import { findReply, ownerAlertNotice } from './reply-notice.js';
import { followupDueSql } from './send-service.js';
import { suppressContact } from './suppression.js';
import { doNotContactSql, manualHoldSql } from './suppression-identity.js';

/**
 * Test end-to-end na IZOLOWANEJ bazie (mala_e2e, schemat z migracjami 001–037, bez danych firm).
 * Uruchamiany tylko z TEST_E2E_HOST i TEST_E2E_PASSWORD_FILE. Nazwa bazy musi zawierać „e2e”, więc nigdy nie wskaże mala_baza.
 * Nic nie wychodzi do sieci: wiadomości są podawane wprost, strony pobierane przez atrapę fetchera.
 */
const host = process.env.TEST_E2E_HOST;
const passwordFile = process.env.TEST_E2E_PASSWORD_FILE;
const database = 'mala_e2e';
const run = Date.now();
const t = host && passwordFile ? test : test.skip;

function pool(): pg.Pool {
  if (!host || !passwordFile) throw new Error('brak TEST_E2E_HOST / TEST_E2E_PASSWORD_FILE');
  return new pg.Pool({ host, port: 5432, user: 'mala_owner', database, password: readFileSync(passwordFile, 'utf8').trim() });
}

const fetcherWith = (html: string | null): PageFetcher => ({
  fetchHtml: async (url: URL): Promise<FetchResult> => (html === null ? { ok: false, reason: 'type' } : { ok: true, url, html }),
});

let seq = 0;

async function company(db: pg.Pool, tag: string): Promise<{ id: string; email: string }> {
  const email = `${tag}-${run}@e2e-${tag}.example`;
  const r = await db.query<{ id: string }>(
    `INSERT INTO companies (source_code, source_ref, name, name_norm, email, domain, status, verification_status)
     VALUES ('manual', $1, $2, lower($2), $3, $4, 'approved', 'verified') RETURNING id`,
    [`e2e-${tag}-${run}`, `E2E ${tag} ${run} Ltd`, email, `e2e-${tag}.example`],
  );
  return { id: r.rows[0]!.id, email };
}

/** Nasza wysyłka sprzed `days` dni: punkt zaczepienia dla odpowiedzi i 7-dniowego follow-upu. */
async function ourSend(db: pg.Pool, companyId: string, email: string, days: number): Promise<string> {
  const messageId = `<sent-${run}-${++seq}@linkaro.co.uk>`;
  await db.query(
    `INSERT INTO outreach_sends (company_id, recipient_email, mode, status, template_version_no, message_id, sent_at)
     VALUES ($1, $2, 'manual', 'sent', 1, $3, now() - ($4 || ' days')::interval)`,
    [companyId, email, messageId, String(days)],
  );
  return messageId;
}

const replyFrom = (from: string, text: string, inReplyTo: string, subject = 'Re: LINKARO website'): InboundMail => ({
  messageId: `<in-${run}-${++seq}@e2e.example>`,
  from,
  subject,
  text,
  inReplyTo,
  references: inReplyTo,
  autoSubmitted: null,
});

async function draftFor(db: pg.Pool, messageId: string) {
  const r = await db.query<{ intent: string; review_status: string; body: string | null; approved_at: Date | null; review_issues: string[] }>(
    `SELECT d.intent, d.review_status, d.body, d.approved_at, d.review_issues
       FROM inbox_drafts d JOIN inbox_messages m ON m.id = d.inbox_message_id WHERE m.message_id = $1`,
    [messageId],
  );
  return r.rows[0] ?? null;
}

async function intentOf(db: pg.Pool, messageId: string): Promise<string | null> {
  const r = await db.query<{ intent: string | null }>('SELECT intent FROM inbox_messages WHERE message_id = $1', [messageId]);
  return r.rows[0]?.intent ?? null;
}

async function followupDue(db: pg.Pool, companyId: string): Promise<boolean> {
  const r = await db.query<{ due: boolean }>(`SELECT ${followupDueSql('c')} AS due FROM companies c WHERE c.id = $1`, [companyId]);
  return r.rows[0]?.due === true;
}

async function closureOf(db: pg.Pool, companyId: string): Promise<string | null> {
  const r = await db.query<{ reason: string }>('SELECT reason FROM outreach_opportunity_closures WHERE company_id = $1', [companyId]);
  return r.rows[0]?.reason ?? null;
}

async function isDoNotContact(db: pg.Pool, companyId: string): Promise<boolean> {
  const r = await db.query<{ hit: boolean }>(`SELECT ${doNotContactSql('c.')} AS hit FROM companies c WHERE c.id = $1`, [companyId]);
  return r.rows[0]?.hit === true;
}

t('INTERESTED: intencja zapisana, szkic gotowy dla Oskara, bez zamknięcia', async () => {
  const db = pool();
  try {
    const c = await company(db, 'interested');
    const sentId = await ourSend(db, c.id, c.email, 2);
    const m = replyFrom(c.email, 'Sounds good, tell me more.\n\nOn Mon, LINKARO wrote:\n> our old text', sentId);
    assert.equal((await processInboundMail(db, m, fetcherWith(null))).result, 'reply');
    assert.equal(await intentOf(db, m.messageId), 'INTERESTED');
    const d = await draftFor(db, m.messageId);
    assert.equal(d?.review_status, 'READY_FOR_DAMIAN', d?.review_issues.join('; '));
    assert.match(d?.body ?? '', /^Hello,/);
    assert.equal(await closureOf(db, c.id), null);
  } finally {
    await db.end();
  }
});

t('QUESTION i PRICE_QUESTION: właściwe szkice, cena bez kwoty', async () => {
  const db = pool();
  try {
    const q = await company(db, 'question');
    const qm = replyFrom(q.email, 'Who handles this at your company?', await ourSend(db, q.id, q.email, 2));
    await processInboundMail(db, qm, fetcherWith(null));
    assert.equal(await intentOf(db, qm.messageId), 'QUESTION');
    assert.equal((await draftFor(db, qm.messageId))?.review_status, 'READY_FOR_DAMIAN');

    const p = await company(db, 'price');
    const pm = replyFrom(p.email, 'How much would this cost for us?', await ourSend(db, p.id, p.email, 2));
    await processInboundMail(db, pm, fetcherWith(null));
    assert.equal(await intentOf(db, pm.messageId), 'PRICE_QUESTION');
    const pd = await draftFor(db, pm.messageId);
    assert.equal(pd?.review_status, 'READY_FOR_DAMIAN', pd?.review_issues.join('; '));
    assert.doesNotMatch(pd?.body ?? '', /[£$€]\s?\d/);
  } finally {
    await db.end();
  }
});

t('NOT_INTERESTED zamyka okazję, bez szkicu i bez suppression', async () => {
  const db = pool();
  try {
    const c = await company(db, 'notint');
    const m = replyFrom(c.email, 'Not interested, thanks.', await ourSend(db, c.id, c.email, 8));
    await processInboundMail(db, m, fetcherWith(null));
    assert.equal(await intentOf(db, m.messageId), 'NOT_INTERESTED');
    assert.equal(await closureOf(db, c.id), 'not_interested');
    assert.equal(await draftFor(db, m.messageId), null);
    const sup = await db.query('SELECT 1 FROM contact_suppressions WHERE email_norm = lower($1)', [c.email]);
    assert.equal(sup.rowCount, 0, 'NOT_INTERESTED nie może ustawiać suppression');
    assert.equal(await isDoNotContact(db, c.id), false);
    assert.equal(await followupDue(db, c.id), false);
  } finally {
    await db.end();
  }
});

t('DO_NOT_CONTACT zachowuje suppression, blokadę i wpada do NIE KONTAKTOWAĆ', async () => {
  const db = pool();
  try {
    const c = await company(db, 'dnc');
    const m = replyFrom(c.email, 'Please unsubscribe me from your mailing list.', await ourSend(db, c.id, c.email, 8));
    assert.equal((await processInboundMail(db, m, fetcherWith(null))).result, 'unsubscribe');
    assert.equal(await intentOf(db, m.messageId), 'DO_NOT_CONTACT');
    const sup = await db.query<{ reason: string }>('SELECT reason FROM contact_suppressions WHERE email_norm = lower($1)', [c.email]);
    assert.equal(sup.rows[0]?.reason, 'unsubscribed');
    const hold = await db.query<{ contact_hold: boolean }>('SELECT contact_hold FROM companies WHERE id = $1', [c.id]);
    assert.equal(hold.rows[0]?.contact_hold, true);
    assert.equal(await closureOf(db, c.id), 'do_not_contact');
    assert.equal(await draftFor(db, m.messageId), null);
    assert.equal(await isDoNotContact(db, c.id), true);
    assert.equal(await followupDue(db, c.id), false);
  } finally {
    await db.end();
  }
});

t('UNCERTAIN trafia do NEEDS DAMIAN z treścią klienta i bez szkicu sprzedażowego', async () => {
  const db = pool();
  try {
    const c = await company(db, 'uncertain');
    const m = replyFrom(c.email, 'Noted.', await ourSend(db, c.id, c.email, 2));
    await processInboundMail(db, m, fetcherWith(null));
    assert.equal(await intentOf(db, m.messageId), 'UNCERTAIN');
    const d = await draftFor(db, m.messageId);
    assert.equal(d?.review_status, 'NEEDS_DAMIAN');
    assert.equal(d?.body, null);
  } finally {
    await db.end();
  }
});

t('odpowiedź blokuje 7-dniowy follow-up; przed odpowiedzią follow-up jest należny', async () => {
  const db = pool();
  try {
    const c = await company(db, 'followup');
    const sentId = await ourSend(db, c.id, c.email, 8);
    assert.equal(await followupDue(db, c.id), true, 'przed odpowiedzią, po 8 dniach, follow-up powinien być należny');
    await processInboundMail(db, replyFrom(c.email, 'Thanks, will come back to you.', sentId), fetcherWith(null));
    assert.equal(await followupDue(db, c.id), false, 'odpowiedź musi blokować follow-up');
  } finally {
    await db.end();
  }
});

t('HAS_WEBSITE_ALREADY z URL: weryfikacja strony, szkic z okazją, sekwencja zatrzymana', async () => {
  const db = pool();
  try {
    const c = await company(db, 'hasweb');
    const m = replyFrom(c.email, 'We already have a website: https://www.e2e-hasweb.example/ thanks.', await ourSend(db, c.id, c.email, 8));
    await processInboundMail(db, m, fetcherWith('<html><head><title>Acme</title></head><body>hi</body></html>'));
    assert.equal(await intentOf(db, m.messageId), 'HAS_WEBSITE_ALREADY');
    const d = await draftFor(db, m.messageId);
    assert.equal(d?.review_status, 'READY_FOR_DAMIAN', d?.review_issues.join('; '));
    assert.match(d?.body ?? '', /e2e-hasweb\.example/);
    assert.equal(await closureOf(db, c.id), 'has_website');
    assert.equal(await followupDue(db, c.id), false, 'nowa sekwencja strony musi być zatrzymana');
  } finally {
    await db.end();
  }
});

t('HAS_WEBSITE_ALREADY bez URL: brak ogólnej oferty, szkic zablokowany', async () => {
  const db = pool();
  try {
    const c = await company(db, 'hasweb2');
    const m = replyFrom(c.email, 'We already have a website, thanks.', await ourSend(db, c.id, c.email, 2));
    await processInboundMail(db, m, fetcherWith(null));
    const d = await draftFor(db, m.messageId);
    assert.equal(d?.review_status, 'BLOCKED');
    assert.equal(d?.body, null);
  } finally {
    await db.end();
  }
});

t('internal_test: szkic tylko do podglądu, zatwierdzenie odrzucone, brak powiadomienia i follow-upu', async () => {
  const db = pool();
  try {
    const c = await company(db, 'itest');
    await suppressContact(db, { email: c.email, companyId: c.id, reason: 'internal_test' });
    const sentId = await ourSend(db, c.id, c.email, 8);
    const m = replyFrom(c.email, 'Sounds good, tell me more.', sentId);
    await processInboundMail(db, m, fetcherWith(null));
    const d = await draftFor(db, m.messageId);
    assert.ok(d, 'szkic dla firmy testowej jest dozwolony');
    assert.equal(await approveDraft(db, (await db.query<{ id: string }>('SELECT id FROM inbox_messages WHERE message_id = $1', [m.messageId])).rows[0]!.id), 'not_ready');
    const found = await findReply(db, m.messageId);
    assert.ok(found);
    assert.equal(ownerAlertNotice(found), null, 'vornvex testowa nie wysyła powiadomienia do właściciela');
    assert.equal(await followupDue(db, c.id), false);
  } finally {
    await db.end();
  }
});

t('trasy szkiców: GET zwraca szkic, zatwierdzenie tylko dla gotowego i bez wysyłki', async () => {
  const db = pool();
  const app = Fastify();
  try {
    const c = await company(db, 'routes');
    const m = replyFrom(c.email, 'Sounds good, tell me more.', await ourSend(db, c.id, c.email, 2));
    await processInboundMail(db, m, fetcherWith(null));
    const id = (await db.query<{ id: string }>('SELECT id FROM inbox_messages WHERE message_id = $1', [m.messageId])).rows[0]!.id;
    registerAutomationRoutes(app, {
      pool: db,
      env: {},
      service: {} as never,
      guards: { admin: async () => undefined, ingest: async () => undefined },
      sendOwnerMail: async () => undefined,
    });
    const get = await app.inject({ method: 'GET', url: `/api/inbox/${id}/draft` });
    assert.equal(get.statusCode, 200);
    assert.equal(get.json().draft.review_status, 'READY_FOR_DAMIAN');
    const approve = await app.inject({ method: 'POST', url: `/api/inbox/${id}/draft/approve`, payload: {} });
    assert.equal(approve.statusCode, 200);
    const row = await draftFor(db, m.messageId);
    assert.ok(row?.approved_at, 'zatwierdzenie ustawia approved_at');
    const missing = await app.inject({ method: 'GET', url: `/api/inbox/${crypto.randomUUID()}/draft` });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
    await db.end();
  }
});

t('COMPANY MATCH bez In-Reply-To: nadawca z adresu, na który pisaliśmy, daje intencję i szkic', async () => {
  const db = pool();
  try {
    const c = await company(db, 'bysender');
    await ourSend(db, c.id, c.email, 2);
    const m: InboundMail = {
      messageId: `<in-${run}-${++seq}@e2e.example>`,
      from: c.email,
      subject: 'Re: LINKARO website',
      text: 'Sounds good, please send more details.',
      inReplyTo: null,
      references: null,
      autoSubmitted: null,
    };
    const outcome = await processInboundMail(db, m, fetcherWith(null));
    assert.equal(outcome.companyId, c.id, 'vornvex dopasowana po adresie nadawcy');
    assert.equal(await intentOf(db, m.messageId), 'INTERESTED');
    assert.equal((await draftFor(db, m.messageId))?.review_status, 'READY_FOR_DAMIAN');
  } finally {
    await db.end();
  }
});

t('widoki: NIE KONTAKTOWAĆ = wypis/skarga; WSTRZYMANE RĘCZNIE = tylko blokada ręczna', async () => {
  const db = pool();
  try {
    const dnc = await company(db, 'viewdnc');
    await suppressContact(db, { email: dnc.email, companyId: dnc.id, reason: 'unsubscribed' });
    const hold = await company(db, 'viewhold');
    await suppressContact(db, { email: hold.email, companyId: hold.id, reason: 'manual_hold' });
    const inView = async (sql: (p: string) => string, id: string): Promise<boolean> =>
      (await db.query<{ hit: boolean }>(`SELECT ${sql('c.')} AS hit FROM companies c WHERE c.id = $1`, [id])).rows[0]?.hit === true;
    assert.equal(await inView(doNotContactSql, dnc.id), true);
    assert.equal(await inView(manualHoldSql, dnc.id), false);
    assert.equal(await inView(doNotContactSql, hold.id), false, 'blokada ręczna nie trafia do NIE KONTAKTOWAĆ');
    assert.equal(await inView(manualHoldSql, hold.id), true);
    assert.equal(await followupDue(db, hold.id), false, 'blokada ręczna nadal blokuje wysyłkę');
  } finally {
    await db.end();
  }
});

const bodyOf = async (db: pg.Pool, messageId: string): Promise<{ body_clean: string | null; snippet: string | null } | null> =>
  (await db.query<{ body_clean: string | null; snippet: string | null }>('SELECT body_clean, snippet FROM inbox_messages WHERE message_id = $1', [messageId])).rows[0] ?? null;

t('pełna treść: długi mail zapisany w całości, cytat poza treścią, podgląd to początek', async () => {
  const db = pool();
  try {
    const c = await company(db, 'longbody');
    const sentId = await ourSend(db, c.id, c.email, 2);
    const long = Array.from({ length: 30 }, () => 'We would like to understand the next step and the timing for a new website.').join(' ').trim();
    const m = replyFrom(c.email, `${long}\n\nOn Tue, 8 Dec 2026 at 10:00, LINKARO <info@linkaro.co.uk> wrote:\n> our earlier offer`, sentId);
    await processInboundMail(db, m, fetcherWith(null));
    const row = await bodyOf(db, m.messageId);
    assert.ok(long.length > 600, 'test musi objąć treść dłuższą niż podgląd');
    assert.equal(row?.body_clean, long, 'pełna czysta treść bez cytatu');
    assert.equal(row?.snippet, long.slice(0, 600), 'podgląd to początek treści klienta');
    const entry = (await companyTimeline(db, c.id)).timeline.find((e) => e.type === 'incoming' && e.body === long);
    assert.ok(entry, 'oś czasu zwraca pełną treść, nie tylko podgląd');
  } finally {
    await db.end();
  }
});

t('HTML bez zwykłego tekstu: treść z HTML trafia do body_clean bez skryptu i cytatu', async () => {
  const db = pool();
  try {
    const c = await company(db, 'htmlbody');
    const sentId = await ourSend(db, c.id, c.email, 2);
    const messageId = `<in-html-${run}-${++seq}@e2e.example>`;
    const mail = inboundMailSchema.parse({
      messageId,
      from: c.email,
      subject: 'Re: LINKARO website',
      html: '<html><body><script>steal()</script><p>Yes, we want a call on Monday.</p><blockquote>our old offer</blockquote></body></html>',
      inReplyTo: sentId,
      references: sentId,
    });
    await processInboundMail(db, mail, fetcherWith(null));
    assert.equal((await bodyOf(db, messageId))?.body_clean, 'Yes, we want a call on Monday.');
  } finally {
    await db.end();
  }
});

t('odbicie nie zapisuje treści klienta; wypis zapisuje jego własne słowa', async () => {
  const db = pool();
  try {
    const b = await company(db, 'bouncebody');
    await ourSend(db, b.id, b.email, 2);
    const bounceId = `<bounce-${run}-${++seq}@e2e.example>`;
    const bounce = await processInboundMail(
      db,
      {
        messageId: bounceId,
        from: 'MAILER-DAEMON@mx.example',
        subject: 'Undelivered Mail Returned to Sender',
        text: `Final-Recipient: rfc822; ${b.email}\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown`,
        inReplyTo: null,
        references: null,
        autoSubmitted: null,
      },
      fetcherWith(null),
    );
    assert.equal(bounce.result, 'bounce');
    assert.equal((await bodyOf(db, bounceId))?.body_clean ?? null, null, 'treść odbicia nie jest treścią klienta');
    const u = await company(db, 'unsubbody');
    const sentU = await ourSend(db, u.id, u.email, 2);
    const unsub = replyFrom(u.email, 'Please remove us from your list.', sentU);
    await processInboundMail(db, unsub, fetcherWith(null));
    assert.equal((await bodyOf(db, unsub.messageId))?.body_clean, 'Please remove us from your list.');
  } finally {
    await db.end();
  }
});

t('internal_test: treść właściciela zapisana, wiadomość oznaczona TEST', async () => {
  const db = pool();
  try {
    const o = await company(db, 'owntest');
    await suppressContact(db, { email: o.email, companyId: o.id, reason: 'internal_test' });
    const sentId = await ourSend(db, o.id, o.email, 2);
    const m = replyFrom(o.email, 'test powiadomienia', sentId);
    await processInboundMail(db, m, fetcherWith(null));
    assert.equal((await bodyOf(db, m.messageId))?.body_clean, 'test powiadomienia');
    const entry = (await companyTimeline(db, o.id)).timeline.find((e) => e.type === 'incoming' && e.body === 'test powiadomienia');
    assert.equal(entry?.is_test, true);
  } finally {
    await db.end();
  }
});

t('retencja 12 miesięcy: treść i podgląd znikają, fakty zostają (wypis AIX, odbicie, internal_test), drugi przebieg nic nie zmienia', async () => {
  const db = pool();
  try {
    const aix = await company(db, 'retaix');
    await suppressContact(db, { email: aix.email, companyId: aix.id, reason: 'unsubscribed' });
    const sentAix = await ourSend(db, aix.id, aix.email, 2);
    const unsub = replyFrom(aix.email, 'Please remove us from your list.', sentAix);
    await processInboundMail(db, unsub, fetcherWith(null));
    await db.query("UPDATE inbox_messages SET received_at = now() - interval '13 months' WHERE message_id = $1", [unsub.messageId]);

    const bounced = await company(db, 'retbounce');
    await ourSend(db, bounced.id, bounced.email, 2);
    const bounceId = `<bounce-ret-${run}-${++seq}@e2e.example>`;
    await processInboundMail(
      db,
      {
        messageId: bounceId,
        from: 'MAILER-DAEMON@mx.example',
        subject: 'Undelivered Mail Returned to Sender',
        text: `Final-Recipient: rfc822; ${bounced.email}\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown`,
        inReplyTo: null,
        references: null,
        autoSubmitted: null,
      },
      fetcherWith(null),
    );
    await db.query("UPDATE inbox_messages SET received_at = now() - interval '13 months' WHERE message_id = $1", [bounceId]);

    const owner = await company(db, 'retowner');
    await suppressContact(db, { email: owner.email, companyId: owner.id, reason: 'internal_test' });
    const sentOwner = await ourSend(db, owner.id, owner.email, 2);
    const ownerMail = replyFrom(owner.email, 'test starej wiadomości', sentOwner);
    await processInboundMail(db, ownerMail, fetcherWith(null));
    await db.query("UPDATE inbox_messages SET received_at = now() - interval '13 months' WHERE message_id = $1", [ownerMail.messageId]);

    const fresh = await company(db, 'retfresh');
    const sentFresh = await ourSend(db, fresh.id, fresh.email, 2);
    const freshMail = replyFrom(fresh.email, 'Interested, please call me.', sentFresh);
    await processInboundMail(db, freshMail, fetcherWith(null));

    const cleaned = await cleanupExpiredInboxContent(db);
    assert.ok(cleaned >= 3, 'co najmniej trzy stare wiadomości wyczyszczone');

    const row = async (id: string) =>
      (await db.query<{ kind: string; company_id: string | null; body_clean: string | null; snippet: string | null }>(
        'SELECT kind, company_id, body_clean, snippet FROM inbox_messages WHERE message_id = $1',
        [id],
      )).rows[0];
    const oldUnsub = await row(unsub.messageId);
    assert.equal(oldUnsub?.body_clean, null);
    assert.equal(oldUnsub?.snippet, null);
    assert.equal(oldUnsub?.kind, 'unsubscribe', 'rodzaj wiadomości zostaje');
    assert.equal(oldUnsub?.company_id, aix.id, 'powiązanie z firmą zostaje');
    assert.equal((await row(bounceId))?.kind, 'bounce');
    assert.equal((await row(bounceId))?.company_id, bounced.id, 'odbicie zostaje powiązane z firmą');
    assert.equal((await row(ownerMail.messageId))?.body_clean, null);
    assert.equal((await row(freshMail.messageId))?.body_clean, 'Interested, please call me.', 'świeża treść zostaje');

    const sup = async (email: string, reason: string) =>
      (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM contact_suppressions WHERE email_norm = $1 AND reason = $2', [email, reason])).rows[0]?.n ?? 0;
    assert.equal(await sup(aix.email, 'unsubscribed'), 1, 'wypis AIX zostaje');
    assert.equal((await db.query<{ hit: boolean }>(`SELECT ${doNotContactSql('c.')} AS hit FROM companies c WHERE c.id = $1`, [aix.id])).rows[0]?.hit, true, 'AIX nadal NIE KONTAKTOWAĆ');
    assert.equal(await sup(bounced.email, 'bounce'), 1, 'fakt zwrotu zostaje');
    assert.equal(await sup(owner.email, 'internal_test'), 1, 'oznaczenie testowe zostaje');

    assert.equal(await cleanupExpiredInboxContent(db), 0, 'drugi przebieg nic nie zmienia (idempotencja)');
  } finally {
    await db.end();
  }
});
