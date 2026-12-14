import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownerAlertNotice, type ReplyCandidate } from './reply-notice.js';

const reply = (over: Partial<ReplyCandidate>): ReplyCandidate => ({
  company: 'Acme Ltd',
  from: 'user2@talbren.fictional',
  subject: 'Re: współpraca',
  snippet: 'Dziękujemy za wiadomość.',
  is_test: false,
  ...over,
});

test('alert o odpowiedzi firmy testowej (internal_test) nie generuje wiadomości do właściciela', () => {
  assert.equal(ownerAlertNotice(reply({ company: 'damian', is_test: true })), null);
});

test('alert o odpowiedzi prawdziwej firmy działa jak dotychczas', () => {
  const notice = ownerAlertNotice(reply({}));
  assert.ok(notice);
  assert.equal(notice.subject, 'LINKARO: odpowiedź od Acme Ltd');
  assert.match(notice.text, /Firma: Acme Ltd/);
});
