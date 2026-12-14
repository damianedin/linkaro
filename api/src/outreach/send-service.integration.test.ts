import { activateTemplateVersion, readActiveTemplate, readTemplateState, saveTemplateVersion } from './template-store.js';
import { approveMessages } from './approval-testkit.test.js';
import { suppressContact } from './suppression.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { OutreachSendService } from './send-service.js';
import { loadMessageSettings } from './message-preview.js';

/**
 * Test na kopii bazy (TEST_SEND_DATABASE_URL) z migracją 014 i aktywnym szablonem. Transport SMTP jest atrapą:
 * nic nie wychodzi do sieci. Wymaga pliku sekretu SMTP_PASSWORD_FILE (w kontenerze testowym: /run/secrets/smtp_password).
 */
const url = process.env.TEST_SEND_DATABASE_URL;
const env = {
  LEGAL_RULES_APPROVED: 'true',
  SMTP_HOST: 'smtp.ionos.co.uk',
  SMTP_PORT: '587',
  SMTP_USER: 'info@linkaro.co.uk',
  SMTP_PASSWORD_FILE: process.env.TEST_SMTP_PASSWORD_FILE ?? '/run/secrets/smtp_password',
  AUTO_SEND_DAILY_LIMIT: '500',
};

interface Sent {
  to: string;
  subject: string;
  html: string;
  attachments?: { cid: string }[];
  list?: { unsubscribe: string };
}

function service(pool: pg.Pool, sent: Sent[], fail = false) {
  return new OutreachSendService({ now: () => new Date('2026-12-14T10:00:00Z'),
    pool,
    env,
    settings: loadMessageSettings({}),
    logoPath: process.env.TEST_LOGO_PATH ?? null,
    backgroundPath: process.env.TEST_BG_PATH ?? null,
    readPassword: () => 'test-password',
    createTransport: () => ({
      sendMail: async (mail: unknown) => {
        if (fail) throw new Error('SMTP 535 authentication failed');
        sent.push(mail as Sent);
        return { messageId: `<test-${sent.length}@linkaro.test>` } as never;
      },
    }),
  });
}

async function insertCompany(pool: pg.Pool, suffix: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO companies (source_code, source_ref, name, name_norm, email, status, verification_status)
     VALUES ('manual', $1, $2, lower($2), $3, 'pending', 'needs_review') RETURNING id`,
    [`send-test-${suffix}-${Date.now()}`, `Send Test ${suffix} Ltd`, `send-test-${suffix}-${Date.now()}@example.com`],
  );
  await approveMessages(pool, result.rows[0]!.id);
  return result.rows[0]!.id;
}

async function openGates(pool: pg.Pool): Promise<void> {
  await pool.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('outreach_master', '{"enabled":true}', now()),
    ('outreach_compliance', '{"reviewer":"test","reviewed_at":"2026-12-01","policy_ref":"test"}', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
}

test('duplikaty: przyjęty mail z błędem zapisu ani niepewne dostarczenie nie są ponawiane; 3 niepewne zatrzymują automat', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    await openGates(pool);
    const sent: Sent[] = [];
    // (a) serwer przyjął wiadomość, zapis dziennika zawodzi
    let broken = true;
    const flaky = {
      connect: () => pool.connect(),
      query: (text: string, values?: unknown[]) => {
        if (broken && text.includes('activity_log')) {
          broken = false;
          return Promise.reject(new Error('disk full'));
        }
        return pool.query(text, values);
      },
    } as unknown as pg.Pool;
    const accepted = await insertCompany(pool, 'logfail');
    assert.equal((await service(flaky, sent).sendToCompany(accepted, 'manual')).ok, true);
    assert.equal(broken, false, 'błąd zapisu musiał wystąpić');
    assert.equal(sent.length, 1);
    const kept = await pool.query('SELECT status FROM outreach_sends WHERE company_id = $1', [accepted]);
    assert.notEqual(kept.rows[0].status, 'failed');
    assert.equal((await service(pool, sent).sendToCompany(accepted, 'manual')).ok, false);
    assert.equal(sent.length, 1);

    // (b) zerwane połączenie bez odpowiedzi
    let calls = 0;
    const timingOut = () =>
      new OutreachSendService({
        now: () => new Date('2026-12-14T10:00:00Z'), pool, env, settings: loadMessageSettings({}), logoPath: null, backgroundPath: null,
        readPassword: () => 'test-password',
        createTransport: () => ({
          sendMail: async () => {
            calls++;
            throw Object.assign(new Error('Timeout'), { timeoutType: 'SOCKET_TIMEOUT', command: 'CONN' });
          },
        }),
      });
    const uncertain = await insertCompany(pool, 'uncertain');
    assert.equal((await timingOut().sendToCompany(uncertain, 'manual')).ok, false);
    const row = await pool.query('SELECT status, error FROM outreach_sends WHERE company_id = $1', [uncertain]);
    assert.equal(row.rows[0].status, 'sending');
    assert.match(row.rows[0].error, /^NIEPEWNE/);
    assert.equal((await timingOut().sendToCompany(uncertain, 'manual')).ok, false);
    assert.equal(calls, 1);

    // (c) trzy niepewne z rzędu w trybie automatycznym wyłączają automat
    for (const key of ['pause1', 'pause2', 'pause3', 'pause4']) await insertCompany(pool, key);
    const auto = timingOut();
    await auto.setAutoEnabled(true, 'test');
    for (let tick = 0; tick < 3; tick++) {
      await pool.query(`UPDATE outreach_sends SET created_at = created_at - interval '2 days'`);
      await pool.query(`UPDATE outreach_followups SET created_at = created_at - interval '2 days'`);
      await pool.query(`DELETE FROM app_settings WHERE key = 'followup'`);
      assert.equal(await auto.autoTick(), 'failed');
    }
    assert.equal(await auto.isAutoEnabled(), false);
    assert.equal(calls, 4);
  } finally {
    await pool.end();
  }
});

test('wersje: zmiana treści unieważnia zgodę; przypomnienie zachowuje wątek i treść LINKARO', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    await openGates(pool);
    const sent: Sent[] = [];
    const stale = await insertCompany(pool, 'stale');
    await pool.query(
      `INSERT INTO outreach_contact_approvals (company_id, email_norm, recipient_name, approved_by, message_type, message_ref, content_hash)
       SELECT company_id, email_norm, recipient_name, 'test', message_type, message_ref, repeat('a', 64) FROM outreach_contact_approvals
        WHERE company_id = $1 AND message_type = 'invitation'`,
      [stale],
    );
    const refused = await service(pool, sent).sendToCompany(stale, 'manual');
    assert.match(!refused.ok ? refused.message : '', /APPROVAL_STALE/);
    assert.equal((await service(pool, sent).outreachStates()).find((row) => row.companyId === stale)?.status, 'APPROVAL_STALE');
    await assert.rejects(pool.query(`UPDATE outreach_contact_approvals SET decision = 'approved' WHERE company_id = $1`, [stale]), /tylko do dopisywania/);

    const renamed = await insertCompany(pool, 'renamed');
    await pool.query(`UPDATE companies SET name = name || ' Holdings Ltd' WHERE id = $1`, [renamed]);
    assert.equal((await service(pool, sent).sendToCompany(renamed, 'manual')).ok, false);
    assert.equal(sent.length, 0);

    const threaded = await insertCompany(pool, 'thread');
    assert.equal((await service(pool, sent).sendToCompany(threaded, 'manual')).ok, true);
    await pool.query(`UPDATE outreach_sends SET sent_at = now() - interval '8 days' WHERE company_id = $1`, [threaded]);
    assert.equal((await service(pool, sent).sendFollowup(threaded, 'manual')).ok, true);
    assert.equal((sent[1] as unknown as { inReplyTo?: string }).inReplyTo, '<test-1@linkaro.test>');
    const link = await pool.query(
      `SELECT f.content_hash <> i.content_hash AS own_content FROM outreach_followups f JOIN outreach_sends i ON i.id = f.invitation_id WHERE f.company_id = $1`,
      [threaded],
    );
    assert.equal(link.rows[0]?.own_content, true);
  } finally {
    await pool.end();
  }
});

test('APPROVAL_STALE: nowa wersja treści albo inny adres wymagają nowego review i nowej zgody; przypomnienie ma własne', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    await openGates(pool);
    const sent: Sent[] = [];
    const svc = () => service(pool, sent);
    const statusOf = async (id: string) => (await svc().outreachStates()).find((row) => row.companyId === id)?.status;
    const company = await insertCompany(pool, 'lifecycle');
    const history = async () =>
      (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM outreach_contact_approvals WHERE company_id = $1', [company])).rows[0]!.n;

    await pool.query(`UPDATE companies SET email = 'new-' || email WHERE id = $1`, [company]);
    assert.equal(await statusOf(company), 'APPROVAL_STALE', 'inny adres');
    await approveMessages(pool, company);
    assert.notEqual(await statusOf(company), 'APPROVAL_STALE');

    await pool.query(`UPDATE companies SET name = 'New ' || name WHERE id = $1`, [company]);
    assert.equal(await statusOf(company), 'APPROVAL_STALE', 'inna nazwa firmy');
    await approveMessages(pool, company);

    const active = (await readActiveTemplate(pool))!;
    const saved = await saveTemplateVersion(pool, {
      baseVersionNo: (await readTemplateState(pool)).headVersionNo,
      content: { ...active.content, closing: 'If this is useful, you can register on our website.' },
      actor: 'test',
    });
    await activateTemplateVersion(pool, { versionNo: saved.versionNo, expectedActiveVersionNo: active.versionNo, actor: 'test' });
    assert.equal(await statusOf(company), 'APPROVAL_STALE', 'nowa treść');
    const refused = await svc().sendToCompany(company, 'manual');
    assert.match(!refused.ok ? refused.message : '', /Communication Review/, 'najpierw review nowej treści');
    const before = await history();
    await approveMessages(pool, company);
    assert.ok((await history()) > before, 'stara zgoda zostaje w historii');
    assert.equal((await svc().sendToCompany(company, 'manual')).ok, true);

    // zgoda na zaproszenie nie obejmuje przypomnienia
    await pool.query(
      `INSERT INTO outreach_contact_approvals (company_id, email_norm, recipient_name, approved_by, decision, message_type, message_ref, content_hash)
       SELECT company_id, email_norm, recipient_name, 'test', 'revoked', message_type, message_ref, content_hash
         FROM outreach_contact_approvals WHERE company_id = $1 AND message_type = 'followup' ORDER BY id DESC LIMIT 1`,
      [company],
    );
    await pool.query(`UPDATE outreach_sends SET sent_at = now() - interval '8 days' WHERE company_id = $1`, [company]);
    assert.equal((await svc().sendFollowup(company, 'manual')).ok, false);
    assert.equal(sent.length, 1);
  } finally {
    await pool.end();
  }
});

test('bramki: bez STOP-off i zgody compliance ręczna wysyłka jest zablokowana', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    await pool.query(`DELETE FROM app_settings WHERE key IN ('outreach_master', 'outreach_compliance')`);
    const sent: Sent[] = [];
    const outcome = await service(pool, sent).sendToCompany(await insertCompany(pool, 'gates'), 'manual');
    assert.equal(outcome.ok, false);
    assert.deepEqual(!outcome.ok && outcome.blockers?.map((b) => b.code), ['outreach_stopped', 'compliance_review_required']);
    const reminder = await service(pool, sent).sendFollowup(await insertCompany(pool, 'gatesfollow'), 'manual');
    assert.equal(reminder.ok, false);
    assert.deepEqual(!reminder.ok && reminder.blockers?.map((b) => b.code), ['outreach_stopped', 'compliance_review_required']);
    assert.equal(sent.length, 0);
  } finally {
    await openGates(pool);
    await pool.end();
  }
});

test('bez zgody i po „nie kontaktuj” nic nie wychodzi', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const sent: Sent[] = [];
    const noConsent = await insertCompany(pool, 'noconsent');
    await pool.query(
      `INSERT INTO outreach_contact_approvals (company_id, email_norm, recipient_name, approved_by, decision, message_type, message_ref, content_hash)
       SELECT company_id, email_norm, recipient_name, 'test', 'revoked', message_type, message_ref, content_hash
         FROM outreach_contact_approvals WHERE company_id = $1`, [noConsent]);
    assert.equal((await service(pool, sent).sendToCompany(noConsent, 'auto')).ok, false);

    const blocked = await insertCompany(pool, 'dnc');
    await suppressContact(pool, { email: null, companyId: blocked, reason: 'manual_hold' });
    assert.equal((await service(pool, sent).sendToCompany(blocked, 'manual')).ok, false);
    assert.equal(sent.length, 0);
  } finally {
    await pool.end();
  }
});

test('wysyłka: nowa vornvex jest potwierdzona, jedna wiadomość na firmę, logo i List-Unsubscribe', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const id = await insertCompany(pool, 'a');
    const row = await pool.query(`SELECT status, verification_status FROM companies WHERE id = $1`, [id]);
    assert.equal(row.rows[0].status, 'approved', 'trigger 014 zatwierdza nową firmę');
    assert.equal(row.rows[0].verification_status, 'verified');

    const sent: Sent[] = [];
    const first = await service(pool, sent).sendToCompany(id, 'manual');
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(sent.length, 1);
    assert.match(sent[0]!.html, /Send Test a Ltd/);
    assert.match(sent[0]!.list!.unsubscribe, /^mailto:info@linkaro\.co\.uk\?subject=Unsubscribe%20/);
    if (process.env.TEST_LOGO_PATH) {
      assert.equal(sent[0]!.attachments?.[0]?.cid, 'linkaro-logo@linkaro.co.uk');
      assert.match(sent[0]!.html, /src="cid:linkaro-logo@linkaro\.co\.uk"/);
    }
    assert.match(sent[0]!.html, /background-image:url\('https:\/\/linkaro\.co\.uk\/assets\/linkaro-email-background\.jpg'\)/, 'tło z linkaro.co.uk');
    assert.ok(!sent[0]!.attachments?.some((a) => a.cid === 'linkaro-background@linkaro.co.uk'), 'tło nie jest załącznikiem');
    assert.match(sent[0]!.html, /<h1[^>]*>Hello Send Test a Ltd,<\/h1>/, 'powitanie z nazwą tej firmy');

    const second = await service(pool, sent).sendToCompany(id, 'manual');
    assert.equal(second.ok, false);
    assert.equal(second.ok === false && second.code, 'ALREADY_SENT');
    assert.equal(sent.length, 1, 'druga wiadomość nie wyszła');

    const parallelId = await insertCompany(pool, 'parallel');
    const svc = service(pool, sent);
    const results = await Promise.all([svc.sendToCompany(parallelId, 'manual'), svc.sendToCompany(parallelId, 'manual')]);
    assert.equal(results.filter((r) => r.ok).length, 1, 'równoległe kliknięcia: tylko jedna wiadomość');
  } finally {
    await pool.end();
  }
});

test('wysyłka: błąd SMTP zapisuje failed i pozwala ponowić; wypis blokuje wysyłkę', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const id = await insertCompany(pool, 'b');
    const failed = await service(pool, [], true).sendToCompany(id, 'manual');
    assert.equal(failed.ok === false && failed.code, 'SEND_FAILED');
    const rows = await pool.query(`SELECT status, error FROM outreach_sends WHERE company_id = $1`, [id]);
    assert.equal(rows.rows[0].status, 'failed');
    assert.match(rows.rows[0].error, /535/);

    const sent: Sent[] = [];
    const retry = await service(pool, sent).sendToCompany(id, 'manual');
    assert.equal(retry.ok, true, 'po błędzie można ponowić');

    const held = await insertCompany(pool, 'held');
    await pool.query(`UPDATE companies SET contact_hold = true WHERE id = $1`, [held]);
    const blocked = await service(pool, sent).sendToCompany(held, 'manual');
    assert.equal(blocked.ok === false && blocked.code, 'SEND_BLOCKED');
  } finally {
    await pool.end();
  }
});

test('AUTO MODE: wyłączony nic nie wysyła, włączony wysyła jedną wiadomość na krok', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const sent: Sent[] = [];
    const svc = service(pool, sent);
    await svc.setAutoEnabled(false, 'test');
    assert.equal(await svc.autoTick(), 'disabled');
    assert.equal(sent.length, 0);

    await insertCompany(pool, 'auto');
    await pool.query(`UPDATE outreach_sends SET created_at = created_at - interval '1 hour' WHERE mode = 'auto'`);
    await pool.query(`UPDATE outreach_followups SET created_at = created_at - interval '1 hour'`);
    await svc.setAutoEnabled(true, 'test');
    const before = (await svc.autoState()).remaining;
    assert.ok(before > 0, 'są firmy do wysyłki');
    assert.equal(await svc.autoTick(), 'sent');
    assert.equal(sent.length, 1);
    const last = svc.lastAutoAttempt();
    assert.equal(last?.sent, true);
    assert.equal(last?.nameCheck, 'passed');
    assert.ok(sent[0]!.html.includes(`>Hello ${last!.companyName.replace(/&/g, '&amp;')},</h1>`), 'mail ma nazwę firmy z kolejki');
    assert.equal(sent[0]!.to, last?.email);
    assert.equal(await svc.autoTick(), 'wait', 'odstęp między mailami pilnuje API');
    assert.equal(sent.length, 1);
    const after = await svc.autoState();
    assert.equal(after.remaining, before - 1);
    assert.equal(after.enabled, true);
    await svc.setAutoEnabled(false, 'test');
  } finally {
    await pool.end();
  }
});

test('AUTO MODE: trzy kolejne błędy SMTP wyłączają AUTO MODE', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const svc = service(pool, [], true);
    // Poprzedni test wysłał mail AUTO MODE przed chwilą; cofamy jego czas, żeby odstęp nie blokował kroków.
    await insertCompany(pool, 'autofail');
    await pool.query(`UPDATE outreach_sends SET created_at = created_at - interval '1 hour' WHERE mode = 'auto'`);
    await pool.query(`UPDATE outreach_followups SET created_at = created_at - interval '1 hour'`);
    await svc.setAutoEnabled(true, 'test');
    for (let i = 0; i < 3; i += 1) assert.equal(await svc.autoTick(), 'failed');
    assert.equal(await svc.isAutoEnabled(), false);
  } finally {
    await pool.end();
  }
});
