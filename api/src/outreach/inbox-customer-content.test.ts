import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CUSTOMER_CONTENT_LIMIT, classifyMail, htmlToText, ownText, SNIPPET_LIMIT } from './inbox-classify.js';
import { inboundMailSchema } from './inbox-service.js';

const SUBJECT = 'Re: LINKARO website';
const base = { messageId: '<c@test>', from: 'user1@corbren.fictional', subject: SUBJECT, text: '' };

test('długa odpowiedź klienta zachowuje całość (nie tylko 600 znaków)', () => {
  const long = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} about our current website and the next steps we would like to discuss.`).join('\n\n');
  const kept = ownText(long, SUBJECT);
  assert.ok(long.length > SNIPPET_LIMIT);
  assert.equal(kept, long.trim());
});

test('treść jest przycinana dopiero na limicie czystej treści', () => {
  const huge = 'a'.repeat(CUSTOMER_CONTENT_LIMIT + 500);
  assert.equal(ownText(huge).length, CUSTOMER_CONTENT_LIMIT);
  assert.equal(CUSTOMER_CONTENT_LIMIT, 20_000);
});

test('htmlToText: usuwa skrypty i style, a treść po nich zostaje', () => {
  assert.equal(htmlToText('<style>p{}</style><script>x()</script>visible').trim(), 'visible');
});

test('htmlToText: niedomknięty blok cytatu nie kasuje treści po nim', () => {
  assert.ok(htmlToText('<p>Hi</p><blockquote>quoted').includes('quoted'));
});

test('htmlToText: patologiczne wejście działa w czasie liniowym (regresja ReDoS)', () => {
  const started = Date.now();
  htmlToText('<script>'.repeat(40_000) + '<'.repeat(100_000) + '<style '.repeat(20_000));
  assert.ok(Date.now() - started < 1000, 'htmlToText zbyt wolny na patologicznym wejściu');
});

test('cytat z jedną linią „On … wrote:” jest odcinany', () => {
  const text = 'Yes, call me on Friday.\n\nOn Tue, 8 Dec 2026 at 10:00, LINKARO <info@linkaro.co.uk> wrote:\n> our offer';
  assert.equal(ownText(text, SUBJECT), 'Yes, call me on Friday.');
});

test('cytat „On … wrote:” złamany na dwie linie jest odcinany', () => {
  const text = 'Could you send the price?\n\nOn Tue, 8 Dec 2026 at 10:00,\nLINKARO <info@linkaro.co.uk> wrote:\nold text we sent';
  assert.equal(ownText(text, SUBJECT), 'Could you send the price?');
});

test('polski cytat „W dniu … napisał(a):” jest odcinany', () => {
  const text = 'Tak, proszę o kontakt.\n\nW dniu 8.12.2026 o 10:00 LINKARO napisał(a):\nnasza wiadomość';
  assert.equal(ownText(text, SUBJECT), 'Tak, proszę o kontakt.');
});

test('linie cytatu z „>” nie trafiają do czystej treści', () => {
  const text = 'Interested.\n> quoted line from us\n> another quoted line';
  assert.equal(ownText(text, SUBJECT), 'Interested.');
});

test('separator podpisu „-- ” kończy treść', () => {
  assert.equal(ownText('Please call me.\n-- \nAndrew Smith\nDirector', SUBJECT), 'Please call me.');
});

test('echo tematu i linia „Subject:” są pomijane, reszta zostaje', () => {
  const text = 'Re: LINKARO website\nSubject: Re: LINKARO website\nWe need a new site.';
  assert.equal(ownText(text, SUBJECT), 'We need a new site.');
});

test('echo tematu w polskiej formie „Temat:” jest pomijany', () => {
  assert.equal(ownText('Temat: LINKARO website\nChcemy porozmawiać.', SUBJECT), 'Chcemy porozmawiać.');
});

test('HTML bez treści zwykłej: tekst z HTML, bez skryptów, styli i cytatów', () => {
  const html = `<html><head><style>p{color:red}</style></head><body>
    <script>alert(1)</script>
    <p>Hello,</p><p>Please call me &amp; the team.&nbsp;Thanks&#39;</p>
    <blockquote>our earlier message</blockquote>
    </body></html>`;
  const parsed = inboundMailSchema.parse({ ...base, html });
  assert.match(parsed.text, /Hello,/);
  assert.match(parsed.text, /Please call me & the team\. Thanks'/);
  assert.doesNotMatch(parsed.text, /alert|color|earlier message/);
  assert.equal(ownText(parsed.text, SUBJECT), 'Hello,\n\nPlease call me & the team. Thanks\'');
});

test('plain text ma pierwszeństwo przed HTML', () => {
  const parsed = inboundMailSchema.parse({ ...base, text: 'Plain wins.', html: '<p>HTML loses</p>' });
  assert.equal(parsed.text, 'Plain wins.');
});

test('zwykły tekst bez HTML przechodzi bez zmian', () => {
  const parsed = inboundMailSchema.parse({ ...base, text: 'Just text.' });
  assert.equal(parsed.text, 'Just text.');
  assert.equal('html' in parsed, false);
});

test('podwójne kodowanie encji nie jest odkodowywane dwa razy', () => {
  assert.equal(htmlToText('<p>&amp;lt;tag&amp;gt;</p>').trim(), '&lt;tag&gt;');
});

test('wypis zapisuje czystą treść klienta, a nie cytat', () => {
  const result = classifyMail({ ...base, text: `Please remove us from your list.\n\nOn Mon, 7 Dec 2026, LINKARO wrote:\n> offer` });
  assert.equal(result.kind, 'unsubscribe');
  assert.equal(result.ownText, 'Please remove us from your list.');
});

test('odbicie nie ma czystej treści klienta do zapisania (wynik dla pustego tekstu)', () => {
  const result = classifyMail({ ...base, from: 'MAILER-DAEMON@mx.example', subject: 'Undelivered', text: 'user unknown: 550 5.1.1 <x@y.z>' });
  assert.equal(result.kind, 'bounce');
});
