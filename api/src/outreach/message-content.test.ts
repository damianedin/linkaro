import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvedSql, contentHashOf, describeMessage } from './message-content.js';
import { DEFAULT_TEMPLATE_CONTENT, FOLLOWUP_TEMPLATE_CONTENT } from './template-content.js';

const settings = { publicApiBaseUrl: null, registerUrl: 'https://www.linkaro.co.uk/' };

test('zmiana treści albo linku daje nowy odcisk; zaproszenie i przypomnienie to osobne treści', () => {
  const base = contentHashOf(DEFAULT_TEMPLATE_CONTENT, settings.registerUrl);
  assert.notEqual(base, contentHashOf({ ...DEFAULT_TEMPLATE_CONTENT, intro: 'Changed.' }, settings.registerUrl));
  assert.notEqual(base, contentHashOf(DEFAULT_TEMPLATE_CONTENT, 'https://www.linkaro.co.uk/claim'));
  assert.notEqual(base, contentHashOf(FOLLOWUP_TEMPLATE_CONTENT, settings.registerUrl));
  assert.match(describeMessage('invitation', DEFAULT_TEMPLATE_CONTENT, 'template v1', settings).text, /\{\{company_name\}\}/);
  assert.throws(() => approvedSql('c', 'invitation', "' OR 1=1"));
});
