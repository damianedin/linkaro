import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderReport, type ReportData } from './daily-report.js';
import { matchRegistrations, sha256, syncRegistrations } from './registration-sync.js';
import { renderReplyNotice } from './reply-notice.js';

const DATA: ReportData = {
  newCompanies: 3,
  queued: 50,
  invitations: 4,
  followups: 1,
  failed: 0,
  registrations: 1,
  autoEnabled: false,
  replies: [{ company: 'Clean Ltd', from: 'info@dunbren.fictional', subject: 'Re: hello\r\nBcc: x@example.com' }],
  unsubscribes: 1,
  bounces: 0,
  unmatched: ['who@example.com'],
};

test('raport: liczby, odpowiedzi i brak znaków sterujących z obcej poczty', () => {
  const report = renderReport(DATA, '2026-12-08');
  assert.equal(report.subject, 'LINKARO 2026-12-08: odpowiedzi 1, wysłane 5, nowe firmy 3');
  assert.match(report.text, /Nowe rejestracje na stronie: 1/);
  assert.match(report.text, /- Clean Ltd <info@dunbren\.fictional>: Re: hello Bcc: x@example\.com/);
  assert.match(report.text, /who@example\.com/);
  assert.doesNotMatch(report.text, /\r/);
});

test('rejestracje: po adresie, po domenie firmowej, nigdy po domenie darmowej skrzynki', () => {
  const matches = matchRegistrations(
    [
      { id: 'a', email: 'info@dunbren.fictional' },
      { id: 'b', email: 'sales@quilvex.fictional' },
      { id: 'c', email: 'user65@example.com' },
      { id: 'd', email: 'info@vornval.fictional' },
    ],
    { emails: [sha256('info@dunbren.fictional')], domains: [sha256('quilvex.fictional'), sha256('gmail.com')] },
  );
  assert.deepEqual(matches, [
    { id: 'a', matchedBy: 'email' },
    { id: 'b', matchedBy: 'domain' },
  ]);
});

test('rejestracje: bez konfiguracji nic nie jest wywoływane', async () => {
  const result = await syncRegistrations({} as never, {}, (() => assert.fail('bez sieci')) as never);
  assert.deepEqual(result, { configured: false });
});

test('powiadomienie o odpowiedzi: temat w jednej linii, akapity w treści, bez znaków sterujących', () => {
  const notice = renderReplyNotice({
    company: 'Acme\r\nBcc: x@y.z Ltd',
    from: 'user9@talbren.fictional',
    subject: '',
    snippet: 'Hello\r\n\r\nthere\u0007',
  });
  assert.doesNotMatch(notice.subject, /[\r\n]/);
  assert.match(notice.text, /\(bez tematu\)/);
  assert.match(notice.text, /Hello\n\nthere/);
  assert.doesNotMatch(notice.text, /\u0007|\r/);
});
