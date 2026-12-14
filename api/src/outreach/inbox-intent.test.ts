import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyIntent } from './inbox-intent.js';

const reply = (ownText: string) => classifyIntent({ kind: 'reply', ownText });

test('wypis i zwrot mają pierwszeństwo nad treścią', () => {
  assert.equal(classifyIntent({ kind: 'unsubscribe', ownText: 'interested' }), 'DO_NOT_CONTACT');
  assert.equal(classifyIntent({ kind: 'bounce', ownText: '' }), 'BOUNCE');
  assert.equal(classifyIntent({ kind: 'auto_reply', ownText: '' }), 'OUT_OF_OFFICE');
});

test('„not interested” nie jest zgodą', () => {
  assert.equal(reply('Thanks, but we are not interested.'), 'NOT_INTERESTED');
});

test('pytanie o cenę i prośba o telefon mają własne intencje', () => {
  assert.equal(reply('How much would this cost?'), 'PRICE_QUESTION');
  assert.equal(reply('Could you give me a call tomorrow?'), 'CALL_REQUEST');
});

test('sygnał zgody na stronę i audyt', () => {
  assert.equal(reply('Yes, interested in a new website.'), 'WEBSITE_INTERESTED');
  assert.equal(reply('Please send the audit report.'), 'AUDIT_INTERESTED');
  assert.equal(reply('Sounds good, tell me more.'), 'INTERESTED');
});

test('vornvex ma już stronę', () => {
  assert.equal(reply('We already have a website, thanks.'), 'HAS_WEBSITE_ALREADY');
});

test('zły odbiorca i pytanie bez zgody', () => {
  assert.equal(reply('Wrong person, please contact our manager.'), 'WRONG_RECIPIENT');
  assert.equal(reply('Who handles this at your company?'), 'QUESTION');
});

test('niejednoznaczne przypadki trafiają do UNCERTAIN (NEEDS DAMIAN)', () => {
  assert.equal(reply('Noted.'), 'UNCERTAIN');
});
