import { approveMessages } from './approval-testkit.test.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import pg from 'pg';
import { audienceBlockers, audienceSql } from './audience.js';
import { registerAutomationRoutes } from './automation-routes.js';
import { processInboundMail } from './inbox-service.js';
import { loadMessageSettings } from './message-preview.js';
import { followupDueSql, OutreachSendService } from './send-service.js';

/** Test na kopii bazy (TEST_SEND_DATABASE_URL) z migracją 015. Transport SMTP jest atrapą. */
const url = process.env.TEST_SEND_DATABASE_URL;
const env = {
  LEGAL_RULES_APPROVED: 'true',
  SMTP_HOST: 'smtp.ionos.co.uk',
  SMTP_PORT: '587',
  SMTP_USER: 'info@linkaro.co.uk',
  SMTP_PASSWORD_FILE: process.env.TEST_SMTP_PASSWORD_FILE ?? '/run/secrets/smtp_password',
  AUTO_SEND_DAILY_LIMIT: '500',
  REPORT_EMAIL_TO: 'owner@example.com',
};
const run = Date.now();

async function openGates(pool: pg.Pool): Promise<void> {
  await pool.query(`INSERT INTO app_settings (key, value, updated_at) VALUES ('outreach_master', '{"enabled":true}', now()),
    ('outreach_compliance', '{"reviewer":"test","reviewed_at":"2026-12-01","policy_ref":"test"}', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
}

function service(pool: pg.Pool, sent: { to: string; subject: string }[]) {
  return new OutreachSendService({ now: () => new Date('2026-12-14T10:00:00Z'),
    pool,
    env,
    settings: loadMessageSettings({}),
    logoPath: null,
    readPassword: () => 'test-password',
    createTransport: () => ({
      sendMail: async (mail: unknown) => {
        sent.push(mail as { to: string; subject: string });
        return { messageId: `<auto-${run}-${sent.length}@linkaro.test>` } as never;
      },
    }),
  });
}

async function insertCompany(pool: pg.Pool, key: string, name: string, email: string) {
  await openGates(pool);
  const result = await pool.query<{ id: string; unsubscribe_token: string }>(
    `INSERT INTO companies (source_code, source_ref, name, name_norm, email, status, verification_status)
     VALUES ('manual', $1, $2, lower($2), $3, 'pending', 'needs_review') RETURNING id, unsubscribe_token`,
    [`auto-test-${key}-${run}`, name, email],
  );
  await approveMessages(pool, result.rows[0]!.id);
  return result.rows[0]!;
}

const mailTo = (key: string) => `${key}-${run}@auto-test-${key}-${run}.co.uk`;
const ageInvite = (pool: pg.Pool, id: string) =>
  pool.query(`UPDATE outreach_sends SET sent_at = now() - interval '8 days', created_at = now() - interval '8 days' WHERE company_id = $1`, [id]);

test('reguła „tylko spółki” w SQL zgadza się z regułą w TypeScript dla każdej firmy', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    await insertCompany(pool, 'cic', `Parity ${run} C.I.C.`, mailTo('cic'));
    await insertCompany(pool, 'sole', `Parity rosvex ${run}`, mailTo('sole'));
    await insertCompany(pool, 'free', `Parity ${run} Ltd`, `parity${run}@hotmail.co.uk`);
    const rows = await pool.query(
      `SELECT c.name, c.email, c.company_number, (${audienceSql('c')}) AS ok FROM companies c WHERE c.email IS NOT NULL`,
    );
    for (const row of rows.rows) {
      const ts = audienceBlockers({ name: row.name, email: row.email, companyNumber: row.company_number }).length === 0;
      assert.equal(row.ok, ts, `${row.name} <${row.email}>`);
    }
  } finally {
    await pool.end();
  }
});

test('do jednoosobowej działalności nie pisze ani automat, ani przycisk', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const sole = await insertCompany(pool, 'manualonly', `Sole Trader ${run}`, mailTo('manualonly'));
    const sent: { to: string; subject: string }[] = [];
    const auto = await service(pool, sent).sendToCompany(sole.id, 'auto');
    assert.equal(auto.ok, false);
    assert.equal(sent.length, 0);
    assert.equal((await service(pool, sent).sendToCompany(sole.id, 'manual')).ok, false, 'ręcznie też dopiero po przeglądzie zgodności');
    assert.equal(sent.length, 0);
  } finally {
    await pool.end();
  }
});

test('przypomnienie: po 7 dniach, raz; odpowiedź, wypis i zwrot je blokują', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const sent: { to: string; subject: string }[] = [];
    const svc = service(pool, sent);
    const make = async (key: string) => {
      const company = await insertCompany(pool, key, `Follow ${key} ${run} Ltd`, mailTo(key));
      const outcome = await svc.sendToCompany(company.id, 'manual');
      assert.ok(outcome.ok);
      return { ...company, messageId: outcome.ok ? outcome.messageId : '' };
    };
    const quiet = await make('quiet');
    const early = await svc.sendFollowup(quiet.id);
    assert.equal(early.ok, false, 'przed upływem 7 dni');
    await ageInvite(pool, quiet.id);
    assert.equal((await svc.sendFollowup(quiet.id)).ok, true);
    assert.match(sent.at(-1)!.subject, /reminder/i);
    assert.equal((await svc.sendFollowup(quiet.id)).ok, false, 'tylko jedno przypomnienie');

    const replied = await make('replied');
    const answer = await processInboundMail(pool, {
      messageId: `<in-reply-${run}>`,
      from: `colleague-${run}@kelvex.fictional`,
      subject: 'Re: LINKARO',
      text: 'Tell me more',
      inReplyTo: replied.messageId,
    });
    assert.deepEqual(answer, { result: 'reply', companyId: replied.id });

    const left = await make('left');
    const unsubscribe = { messageId: `<in-unsub-${run}>`, from: mailTo('left'), subject: 'Re: LINKARO', text: 'Unsubscribe' };
    assert.equal((await processInboundMail(pool, unsubscribe)).result, 'unsubscribe');
    assert.equal((await processInboundMail(pool, unsubscribe)).result, 'duplicate');
    const hold = await pool.query('SELECT contact_hold FROM companies WHERE id = $1', [left.id]);
    assert.equal(hold.rows[0].contact_hold, true);

    const bounced = await make('bounced');
    const bounce = await processInboundMail(pool, {
      messageId: `<in-bounce-${run}>`,
      from: 'mailer-daemon@example.net',
      subject: 'Mail delivery failed',
      text: `Final-Recipient: rfc822; ${mailTo('bounced')}\nStatus: 5.1.1`,
    });
    assert.deepEqual(bounce, { result: 'bounce', companyId: bounced.id });

    for (const company of [replied, left, bounced]) {
      await ageInvite(pool, company.id);
      assert.equal((await svc.sendFollowup(company.id)).ok, false);
    }
  } finally {
    await pool.end();
  }
});

test('poczta niezwiązana z wysyłką nie jest zapisywana; wypis po tokenie działa z obcego adresu', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const noise = { messageId: `<noise-${run}>`, from: 'user73@dunvex.fictional', subject: 'Offer', text: 'Buy now. Unsubscribe here.' };
    assert.equal((await processInboundMail(pool, noise)).result, 'ignored');
    const stored = await pool.query('SELECT 1 FROM inbox_messages WHERE message_id = $1', [noise.messageId]);
    assert.equal(stored.rowCount, 0);

    const company = await insertCompany(pool, 'token', `Token ${run} Ltd`, mailTo('token'));
    const result = await processInboundMail(pool, {
      messageId: `<token-${run}>`,
      from: `boss-${run}@kelvex.fictional`,
      subject: `Unsubscribe ${company.unsubscribe_token}`,
      text: '',
    });
    assert.deepEqual(result, { result: 'unsubscribe', companyId: company.id });
    const suppressed = await pool.query('SELECT 1 FROM contact_suppressions WHERE company_id = $1', [company.id]);
    assert.equal(suppressed.rowCount, 2, 'adres firmy i adres nadawcy');
  } finally {
    await pool.end();
  }
});

test('raport: wymaga tokenu automatyzacji i wychodzi raz dziennie', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const app = Fastify();
  try {
    const mails: string[] = [];
    await pool.query(`UPDATE app_settings SET value = '{}' WHERE key = 'daily_report'`);
    registerAutomationRoutes(app, {
      pool,
      env,
      service: service(pool, []),
      guards: {
        admin: async () => undefined,
        ingest: async (request, reply) => {
          if (request.headers.authorization !== 'Bearer t') return reply.code(401).send({});
        },
      },
      sendOwnerMail: async (to) => {
        mails.push(to);
      },
    });
    assert.equal((await app.inject({ method: 'POST', url: '/api/report/daily' })).statusCode, 401);
    const headers = { authorization: 'Bearer t' };
    assert.equal((await app.inject({ method: 'POST', url: '/api/report/daily', headers })).json().sent, true);
    assert.equal((await app.inject({ method: 'POST', url: '/api/report/daily', headers })).json().sent, false);
    assert.deepEqual(mails, ['owner@example.com']);
    const preview = await app.inject({ method: 'GET', url: '/api/report/daily/preview' });
    assert.match(preview.json().text, /raport/);
  } finally {
    await app.close();
    await pool.end();
  }
});

test('odpowiedź firmy wysyła właścicielowi jedno powiadomienie; błąd SMTP nie gubi odpowiedzi', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const app = Fastify();
  try {
    const mails: { to: string; subject: string; text: string }[] = [];
    let smtpDown = false;
    registerAutomationRoutes(app, {
      pool,
      env,
      service: service(pool, []),
      guards: { admin: async () => undefined, ingest: async () => undefined },
      sendOwnerMail: async (to, subject, text) => {
        if (smtpDown) throw Object.assign(new Error('smtp'), { code: 'ECONNECTION' });
        mails.push({ to, subject, text });
      },
    });
    const company = await insertCompany(pool, 'notice', `Notice ${run} Ltd`, mailTo('notice'));
    assert.equal((await service(pool, []).sendToCompany(company.id, 'manual')).ok, true);
    const post = async (messageId: string, text: string, autoSubmitted?: string) =>
      app.inject({
        method: 'POST',
        url: '/api/inbox/messages',
        payload: { messageId, from: mailTo('notice'), subject: 'Re: LINKARO', text, autoSubmitted },
      });

    assert.equal((await post(`<n1-${run}>`, 'Yes please, tell me more')).json().result, 'reply');
    assert.equal((await post(`<n1-${run}>`, 'Yes please, tell me more')).json().result, 'duplicate');
    assert.equal(mails.length, 1);
    assert.equal(mails[0]!.to, 'owner@example.com');
    assert.match(mails[0]!.subject, /Notice \d+ Ltd/);
    assert.match(mails[0]!.text, /Yes please, tell me more/);

    assert.equal((await post(`<n2-${run}>`, 'I am away', 'auto-replied')).json().result, 'auto_reply');
    assert.equal((await post(`<n3-${run}>`, 'Unsubscribe')).json().result, 'unsubscribe');
    assert.equal(mails.length, 1, 'autoodpowiedź i wypis nie powiadamiają');

    smtpDown = true;
    const failed = await post(`<n4-${run}>`, 'One more question');
    assert.equal(failed.statusCode, 200);
    assert.equal(failed.json().result, 'reply');
  } finally {
    await app.close();
    await pool.end();
  }
});

test('przypomnienie ręczne: tylko ze zgodą, po 7 dniach, raz; blokady działają', { skip: !url }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  try {
    const sent: { to: string; subject: string }[] = [];
    const svc = service(pool, sent);
    const make = async (key: string) => {
      const company = await insertCompany(pool, key, `Hand ${key} ${run} Ltd`, mailTo(key));
      assert.equal((await svc.sendToCompany(company.id, 'manual')).ok, true);
      return company;
    };
    const dueFlag = async (id: string) =>
      (await pool.query(`SELECT ${followupDueSql('c')} AS due FROM companies c WHERE c.id = $1`, [id])).rows[0].due;

    const sole = await make('handsole');
    assert.equal(await dueFlag(sole.id), false);
    assert.equal((await svc.sendFollowup(sole.id, 'manual')).ok, false, 'przed upływem 7 dni');
    await ageInvite(pool, sole.id);
    assert.equal(await dueFlag(sole.id), true);
    assert.equal((await svc.sendFollowup(sole.id, 'manual')).ok, true);
    const row = await pool.query('SELECT mode FROM outreach_followups WHERE company_id = $1', [sole.id]);
    assert.deepEqual(row.rows, [{ mode: 'manual' }]);
    assert.equal(await dueFlag(sole.id), false);
    assert.equal((await svc.sendFollowup(sole.id, 'manual')).ok, false, 'tylko jedno');

    const replied = await make('handreplied');
    await processInboundMail(pool, { messageId: `<hand-reply-${run}>`, from: mailTo('handreplied'), subject: 'Re', text: 'Hello' });
    const registered = await make('handregistered');
    await pool.query(`INSERT INTO company_registrations (company_id, matched_by) VALUES ($1, 'manual')`, [registered.id]);
    for (const company of [replied, registered]) {
      await ageInvite(pool, company.id);
      assert.equal(await dueFlag(company.id), false);
      assert.equal((await svc.sendFollowup(company.id, 'manual')).ok, false);
    }
  } finally {
    await pool.end();
  }
});
