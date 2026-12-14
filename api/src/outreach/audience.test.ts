import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FREE_EMAIL_DOMAINS } from '../normalize.js';
import { audienceBlockers, audienceSql, isPrivateMailbox } from './audience.js';

const check = (name: string, email: string | null, companyNumber: string | null = null) =>
  audienceBlockers({ name, email, companyNumber });

test('spółka z własną domeną przechodzi', () => {
  for (const name of ['Clean Ltd', 'CLEAN LIMITED', 'Clean LLP', 'Clean PLC', 'Clean C.I.C.', 'Clean (Scotland) Ltd.']) {
    assert.deepEqual(check(name, 'info@dunbren.fictional'), [], name);
  }
  assert.deepEqual(check('Clean Services', 'info@dunbren.fictional', 'SC900001'), [], 'numer Companies House');
});

test('jednoosobowa działalność i prywatna skrzynka zostają tylko do ręcznej wysyłki', () => {
  assert.deepEqual(check('Jan Cleaning', 'info@vexvex.fictional'), ['not_a_company']);
  assert.deepEqual(check('rosvex', 'info@rosvex.fictional'), ['not_a_company']);
  assert.deepEqual(check('Clean Ltd', 'user70@gmail.com'), ['private_mailbox']);
  assert.deepEqual(check('Jan Cleaning', 'user71@hotmail.co.uk'), ['not_a_company', 'private_mailbox']);
});

test('warunek SQL używa tych samych stałych', () => {
  const sql = audienceSql('c');
  assert.match(sql, /nullif\(c\.company_number, ''\) IS NOT NULL/);
  assert.match(sql, /ltd\|limited\|llp\|plc\|cic/);
  assert.match(sql, /c\.email !~\* '@\(gmail\|/);
});

test('każda darmowa domena z listy wspólnej jest też w warunku SQL', () => {
  const pattern = /c\.email !~\* '([^']+)'/.exec(audienceSql('c'))?.[1] ?? '';
  const sqlRegex = new RegExp(pattern, 'i');
  for (const domain of FREE_EMAIL_DOMAINS) {
    assert.ok(sqlRegex.test(`x@${domain}`), domain);
    assert.ok(isPrivateMailbox(`x@${domain}`), domain);
  }
});
