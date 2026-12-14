import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMail, ownText, type InboundMail } from './inbox-classify.js';

const mail = (over: Partial<InboundMail>): InboundMail => ({
  messageId: '<1@test>',
  from: 'info@corbren.fictional',
  subject: 'Re: Get found by local customers on LINKARO',
  text: '',
  ...over,
});

const QUOTED = `\n\nOn Tue, 8 Dec 2026 at 10:00, LINKARO <info@linkaro.co.uk> wrote:\n> Unsubscribe from future invitations or simply reply with "Unsubscribe".`;

test('zwykła odpowiedź z cytatem naszej stopki nie jest wypisem', () => {
  const result = classifyMail(mail({ text: `Hi, how much does it cost?${QUOTED}`, inReplyTo: '<abc@linkaro.co.uk>' }));
  assert.equal(result.kind, 'reply');
  assert.equal(result.ownText, 'Hi, how much does it cost?');
  assert.deepEqual(result.referencedIds, ['<abc@linkaro.co.uk>']);
});

test('prośby o rezygnację', () => {
  for (const text of ['Unsubscribe', 'Please remove us from your list.', 'STOP', 'please stop emailing', "Don't contact us again"]) {
    assert.equal(classifyMail(mail({ text: `${text}${QUOTED}` })).kind, 'unsubscribe', text);
  }
  assert.equal(classifyMail(mail({ subject: 'unsubscribe', text: '' })).kind, 'unsubscribe');
});

test('token z nagłówka List-Unsubscribe jest odczytywany z tematu', () => {
  const result = classifyMail(mail({ from: 'user78@obervex.fictional', subject: 'Unsubscribe 329DB069-4b91-45c7-9087-e2bef1f1013d' }));
  assert.equal(result.kind, 'unsubscribe');
  assert.equal(result.token, '329db069-4b91-45c7-9087-e2bef1f1013d');
});

test('autoodpowiedź nie jest odpowiedzią ani wypisem', () => {
  assert.equal(classifyMail(mail({ subject: 'Automatic reply: LINKARO', text: 'I am away.' })).kind, 'auto_reply');
  assert.equal(classifyMail(mail({ text: 'We got your mail', autoSubmitted: 'auto-replied' })).kind, 'auto_reply');
  assert.equal(classifyMail(mail({ text: 'Yes please', autoSubmitted: 'no' })).kind, 'reply');
});

test('trwały zwrot w formacie DSN i IONOS', () => {
  const dsn = classifyMail(mail({
    from: 'mailer-daemon@sparvex.fictional',
    subject: 'Undelivered Mail Returned to Sender',
    text: 'Final-Recipient: rfc822; user80@corbren.fictional\nAction: failed\nStatus: 5.1.1',
  }));
  assert.equal(dsn.kind, 'bounce');
  assert.deepEqual(dsn.failedRecipients, ['user80@corbren.fictional']);

  const exim = classifyMail(mail({
    from: 'mailer-daemon@treyvex.fictional',
    subject: 'Mail delivery failed: returning message to sender',
    text: 'This message was created automatically by mail delivery software.\n\nuser80@corbren.fictional\n  SMTP error from remote server: 550 No such user',
  }));
  assert.equal(exim.kind, 'bounce');
  assert.deepEqual(exim.failedRecipients, ['user80@corbren.fictional']);
});

test('opóźnienie dostarczenia nie wyklucza adresu', () => {
  const result = classifyMail(mail({ from: 'postmaster@example.com', subject: 'Delivery delayed', text: 'will retry\nuser80@corbren.fictional\nStatus: 4.4.7' }));
  assert.equal(result.kind, 'auto_reply');
});

test('zwykły nadawca nie może udawać zwrotu', () => {
  assert.equal(classifyMail(mail({ text: 'Final-Recipient: rfc822; user83@example.com\nStatus: 5.1.1' })).kind, 'reply');
});

test('ownText ucina cytat', () => {
  assert.equal(ownText('a\n> b\nc'), 'a');
});
