import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSendingAllowed, loadMailConfig, MailConfigError } from './config.js';

const base = {
  SMTP_HOST: 'smtp.ionos.co.uk',
  SMTP_PORT: '587',
  SMTP_PASSWORD_FILE: '/run/secrets/smtp_password',
  LEGAL_RULES_APPROVED: 'false',
};

test('valid IONOS UK configuration loads with fixed sender and STARTTLS', () => {
  const c = loadMailConfig(base);
  assert.equal(c.fromName, 'LINKARO');
  assert.equal(c.fromAddress, 'info@linkaro.co.uk');
  assert.equal(c.replyTo, 'info@linkaro.co.uk');
  assert.equal(c.smtpMode, 'starttls');
  assert.equal(c.smtpUser, 'info@linkaro.co.uk');
});

test('port 465 selects implicit TLS', () => {
  assert.equal(loadMailConfig({ ...base, SMTP_PORT: '465' }).smtpMode, 'implicit_tls');
});

test('config never contains a password value, only the secret file path', () => {
  const c = loadMailConfig({ ...base, SMTP_PASSWORD: 'PLACEHOLDER_SMTP_PASSWORD' });
  assert.equal(c.passwordFile, '/run/secrets/smtp_password');
  assert.ok(!JSON.stringify(c).includes('should-not-be-read'));
});

test('other sender address is refused (no spoofing)', () => {
  assert.throws(() => loadMailConfig({ ...base, MAIL_FROM_ADDRESS: 'ceo@linkaro.co.uk' }), MailConfigError);
});

test('other reply-to is refused', () => {
  assert.throws(() => loadMailConfig({ ...base, MAIL_REPLY_TO: 'someone@example.com' }), MailConfigError);
});

test('non-allowlisted SMTP host is refused (internal IONOS panel hostname)', () => {
  assert.throws(
    () => loadMailConfig({ ...base, SMTP_HOST: 'smtp-1and1.live.any.po.server.lan' }),
    MailConfigError,
  );
});

test('port 25 or other ports are refused', () => {
  assert.throws(() => loadMailConfig({ ...base, SMTP_PORT: '25' }), MailConfigError);
});

test('password file outside /run/secrets is refused', () => {
  assert.throws(() => loadMailConfig({ ...base, SMTP_PASSWORD_FILE: 'D:/example-secrets/smtp_password' }), MailConfigError);
  assert.throws(() => loadMailConfig({ ...base, SMTP_PASSWORD_FILE: '/run/secrets/../etc/passwd' }), MailConfigError);
});

test('sending is blocked while LEGAL_RULES_APPROVED=false', () => {
  assert.throws(() => assertSendingAllowed(loadMailConfig(base)), MailConfigError);
});

test('sending gate opens only when LEGAL_RULES_APPROVED=true', () => {
  assert.doesNotThrow(() => assertSendingAllowed(loadMailConfig({ ...base, LEGAL_RULES_APPROVED: 'true' })));
});
