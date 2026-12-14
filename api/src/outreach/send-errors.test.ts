import { isUncertainDelivery } from './send-errors.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPermanentRecipientError } from './send-errors.js';

test('recognises the permanent recipient rejections seen in production', () => {
  assert.equal(
    isPermanentRecipientError("Can't send mail - all recipients were rejected: 550-Requested action not taken: mailbox unavailable\n550 invalid DNS MX or A/AAAA resource record 1MSI6i-1xz8eZ49Ye-00I6MT"),
    true,
  );
  assert.equal(isPermanentRecipientError('550 5.1.1 <user85@vexbren.fictional>: Recipient address rejected: user unknown'), true);
  assert.equal(isPermanentRecipientError('554 5.1.2 Bad destination host'), true);
});

test('does not treat temporary or unrelated failures as permanent', () => {
  assert.equal(isPermanentRecipientError('421 Service not available, closing transmission channel'), false);
  assert.equal(isPermanentRecipientError('Connection timed out'), false);
  assert.equal(isPermanentRecipientError('535 5.7.8 Authentication credentials invalid'), false);
});

test('niepewna wysyłka: bez ponowienia; błędy sprzed transmisji można ponowić', () => {
  assert.equal(isUncertainDelivery(Object.assign(new Error('Timeout'), { timeoutType: 'SOCKET_TIMEOUT', command: 'CONN' })), true);
  assert.equal(isUncertainDelivery(new Error('Connection closed unexpectedly')), true);
  assert.equal(isUncertainDelivery(Object.assign(new Error('Connection timeout'), { timeoutType: 'CONNECT_TIMEOUT' })), false);
  assert.equal(isUncertainDelivery(Object.assign(new Error('rejected'), { command: 'DATA', responseCode: 451 })), false);
});
