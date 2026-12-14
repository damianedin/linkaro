import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Transporter } from 'nodemailer';
import { loadMailConfig, type MailConfig } from './config.js';
import { createSmtpTransport } from './transport.js';
import { readSmtpPassword, SmtpSecretError } from './secret.js';
import { SendBlockedError, sendApprovedEmail, type ApprovedMessage } from './send.js';

const env = {
  SMTP_HOST: 'smtp.ionos.co.uk',
  SMTP_PORT: '587',
  SMTP_PASSWORD_FILE: '/run/secrets/smtp_password',
  LEGAL_RULES_APPROVED: 'false',
};
const configClosed: MailConfig = loadMailConfig(env);
const configOpen: MailConfig = loadMailConfig({ ...env, LEGAL_RULES_APPROVED: 'true' });

const okMessage: ApprovedMessage = {
  to: 'contact@corvex.fictional',
  subject: 'Get found by local customers on LINKARO',
  html: '<p>x</p>',
  text: 'x',
  approvedBy: 'owner',
  eligibility: { suppressed: false, contactHold: false, emailVerified: true },
};

function fakeTransport() {
  const sent: Record<string, unknown>[] = [];
  const transport = {
    sendMail: async (mail: Record<string, unknown>) => {
      sent.push(mail);
      return { messageId: '<test-1@linkaro.co.uk>' };
    },
  } as unknown as Pick<Transporter, 'sendMail'>;
  return { sent, transport };
}

test('sending is refused while LEGAL_RULES_APPROVED=false, even if approved', async () => {
  const f = fakeTransport();
  await assert.rejects(sendApprovedEmail(configClosed, f.transport, okMessage));
  assert.equal(f.sent.length, 0);
});

test('unapproved message is refused', async () => {
  const f = fakeTransport();
  await assert.rejects(sendApprovedEmail(configOpen, f.transport, { ...okMessage, approvedBy: '  ' }), SendBlockedError);
  assert.equal(f.sent.length, 0);
});

test('suppressed address is refused', async () => {
  const f = fakeTransport();
  const msg = { ...okMessage, eligibility: { ...okMessage.eligibility, suppressed: true } };
  await assert.rejects(sendApprovedEmail(configOpen, f.transport, msg), SendBlockedError);
  assert.equal(f.sent.length, 0);
});

test('contact hold is refused', async () => {
  const f = fakeTransport();
  const msg = { ...okMessage, eligibility: { ...okMessage.eligibility, contactHold: true } };
  await assert.rejects(sendApprovedEmail(configOpen, f.transport, msg), SendBlockedError);
  assert.equal(f.sent.length, 0);
});

test('unverified e-mail is refused', async () => {
  const f = fakeTransport();
  const msg = { ...okMessage, eligibility: { ...okMessage.eligibility, emailVerified: false } };
  await assert.rejects(sendApprovedEmail(configOpen, f.transport, msg), SendBlockedError);
  assert.equal(f.sent.length, 0);
});

test('malformed or header-injection recipient is refused', async () => {
  const f = fakeTransport();
  await assert.rejects(sendApprovedEmail(configOpen, f.transport, { ...okMessage, to: 'user19@treybren.fictional\r\nBcc: x@y.z' }), SendBlockedError);
  await assert.rejects(sendApprovedEmail(configOpen, f.transport, { ...okMessage, to: 'not-an-address' }), SendBlockedError);
  assert.equal(f.sent.length, 0);
});

test('approved, eligible message is sent with sender and reply-to from config only', async () => {
  const f = fakeTransport();
  const result = await sendApprovedEmail(configOpen, f.transport, okMessage);
  assert.equal(result.messageId, '<test-1@linkaro.co.uk>');
  assert.equal(f.sent.length, 1);
  const mail = f.sent[0] as { from: { name: string; address: string }; replyTo: string; to: string };
  assert.deepEqual(mail.from, { name: 'LINKARO', address: 'info@linkaro.co.uk' });
  assert.equal(mail.replyTo, 'info@linkaro.co.uk');
  assert.equal(mail.to, okMessage.to);
});

test('SMTP transport uses STARTTLS on 587 and implicit TLS on 465, without connecting', () => {
  const t587 = createSmtpTransport(configOpen, 'pw') as unknown as { options: Record<string, unknown> };
  assert.equal(t587.options.host, 'smtp.ionos.co.uk');
  assert.equal(t587.options.port, 587);
  assert.equal(t587.options.secure, false);
  assert.equal(t587.options.requireTLS, true);
  const t465 = createSmtpTransport(loadMailConfig({ ...env, SMTP_PORT: '465', LEGAL_RULES_APPROVED: 'true' }), 'pw') as unknown as {
    options: Record<string, unknown>;
  };
  assert.equal(t465.options.secure, true);
});

test('secret reader accepts only files under /run/secrets and never leaks content into errors', () => {
  assert.throws(() => readSmtpPassword('D:/example-secrets/smtp_password', () => 'x'), SmtpSecretError);
  assert.throws(
    () => readSmtpPassword('/run/secrets/smtp_password', () => '   \n'),
    (e: Error) => e instanceof SmtpSecretError && e.message === 'Secret SMTP jest pusty',
  );
  assert.throws(
    () => readSmtpPassword('/run/secrets/smtp_password', () => { throw new Error('SECRET-CONTENT'); }),
    (e: Error) => e instanceof SmtpSecretError && !e.message.includes('SECRET-CONTENT'),
  );
  assert.equal(readSmtpPassword('/run/secrets/smtp_password', () => ' pw-value \n'), 'pw-value');
});
