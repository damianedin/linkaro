import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planManualData, promotionBundleSchema, type PromotionBundle } from './promotion-data.js';

const field = (name: string, value: string | null, verified = true) => ({ field: name, value, verified, evidence: verified ? 'wizytówka firmy' : null, entered_by: 'Oskar', entered_at: '2026-12-10T10:00:00.000Z' });
const bundle = (...fields: ReturnType<typeof field>[]): PromotionBundle => promotionBundleSchema.parse({ version: 1, lead_id: 6, ch_number: 'SC900038', fields });

test('nowa vornvex: ręczne dane przechodzą, także niepotwierdzone; ręczna wartość wygrywa z kodem kandydata', () => {
  const plan = planManualData(bundle(field('phone', '0131 000 0000'), field('city', 'Edinburgh', false), field('postcode', 'EH11 4JH', false)), { name: 'A', postcode: 'EH1 1AA' }, true, new Set());
  assert.deepEqual([plan.write.map((f) => f.field), plan.write.map((f) => f.verified), plan.conflicts], [['phone', 'city', 'postcode'], [true, false, false], []]);
});

test('konflikt tożsamości, innej strony albo istniejącej wartości → przegląd człowieka', () => {
  assert.equal(planManualData(bundle(field('company_number', 'SC900039')), { company_number: 'SC900038' }, true, new Set()).conflicts.length, 1);
  assert.equal(planManualData(bundle(field('website', 'https://vornval.fictional')), { website: 'https://treytal.fictional/' }, true, new Set()).conflicts.length, 1);
  assert.equal(planManualData(bundle(field('phone', '0131 111 1111')), { phone: '0131 222 2222' }, false, new Set()).conflicts.length, 1);
});

test('ta sama wartość to nie konflikt; pole z ręcznym wpisem w LINKARO nie jest ruszane', () => {
  assert.deepEqual(planManualData(bundle(field('website', 'https://www.treytal.fictional')), { website: 'https://treytal.fictional/' }, true, new Set()).conflicts, []);
  assert.deepEqual(planManualData(bundle(field('phone', '0131 111 1111')), { phone: '0131 222 2222' }, false, new Set(['phone'])), { write: [], conflicts: [] });
});
