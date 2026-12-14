import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoSpacingSeconds, isWithinContactWindow, nextContactWindow, planSlots } from './business-hours.js';

const open = (iso: string) => isWithinContactWindow(new Date(iso));

test('okno kontaktu: granice dnia, piątek i weekend (zima, GMT)', () => {
  assert.equal(open('2026-12-14T08:59:00Z'), false);
  assert.equal(open('2026-12-14T09:00:00Z'), true);
  assert.equal(open('2026-12-14T16:59:00Z'), true);
  assert.equal(open('2026-12-14T17:00:00Z'), false);
  assert.equal(open('2026-12-18T14:59:00Z'), true);
  assert.equal(open('2026-12-18T15:00:00Z'), false);
  assert.equal(open('2026-12-12T11:00:00Z'), false);
  assert.equal(open('2026-12-13T11:00:00Z'), false);
});

test('zmiana czasu: po ostatniej niedzieli marca i października godziny są londyńskie', () => {
  assert.equal(open('2027-03-29T08:00:00Z'), true); // 09:00 BST
  assert.equal(open('2027-03-29T16:00:00Z'), false); // 17:00 BST
  assert.equal(open('2026-10-26T08:00:00Z'), false); // 08:00 GMT
  assert.equal(open('2026-10-26T09:00:00Z'), true);
});

test('z soboty najbliższe okno to poniedziałek 09:00, a limit jest rozłożony', () => {
  assert.equal(nextContactWindow(new Date('2026-12-12T16:07:00Z')).toISOString(), '2026-12-14T09:00:00.000Z');
  assert.equal(autoSpacingSeconds(90, 5), 4320);
  assert.equal(autoSpacingSeconds(90, 500), 90);
});

test('weekendowy backlog rozkłada się na dni, bez salwy o 9:00', () => {
  const slots = planSlots(7, new Date('2026-12-12T12:00:00Z'), 4320, 5).map((slot) => slot.toISOString());
  assert.deepEqual(slots.slice(0, 2), ['2026-12-14T09:00:00.000Z', '2026-12-14T10:12:00.000Z']);
  assert.equal(slots.filter((slot) => slot.startsWith('2026-12-14')).length, 5);
  assert.equal(slots[5], '2026-12-15T09:00:00.000Z');
  assert.equal(new Set(slots).size, 7);
});
