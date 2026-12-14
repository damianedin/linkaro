import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FetchResult, PageFetcher } from '../enrichment/fetcher.js';
import { assessHtml, extractWebsiteUrl, verifyWebsite } from './inbox-website.js';

const GOOD_HTML = '<html><head><title>Acme</title><meta name="viewport" content="width=device-width"><meta name="description" content="x"></head></html>';
const fakeFetcher = (result: FetchResult): PageFetcher => ({ fetchHtml: async () => result });
const https = (url: string) => new URL(url);

test('adres strony bierze się tylko z treści klienta i dostaje https', () => {
  assert.equal(extractWebsiteUrl('Please see www.corbren.fictional today.'), 'https://www.corbren.fictional');
  assert.equal(extractWebsiteUrl('Our site is https://www.mirbren.fictional/about, thanks'), 'https://www.mirbren.fictional/about');
  assert.equal(extractWebsiteUrl('We already have a website, thanks.'), null);
});

test('dobra strona nie daje okazji; brak viewport i opisu daje konkretne problemy po angielsku', () => {
  assert.deepEqual(assessHtml(GOOD_HTML, https('https://mirbren.fictional')), []);
  const issues = assessHtml('<html><head><title>x</title></head></html>', https('https://mirbren.fictional'));
  assert.equal(issues.length, 2);
  assert.ok(issues.every((issue) => /^the /.test(issue)), issues.join(' | '));
});

test('weryfikacja przez wstrzyknięty fetcher zwraca okazję tylko dla realnych problemów', async () => {
  const check = await verifyWebsite('https://mirbren.fictional', fakeFetcher({ ok: true, url: https('http://mirbren.fictional/'), html: '<html></html>' }));
  assert.equal(check.ok, true);
  if (check.ok) {
    assert.ok(check.opportunity);
    assert.equal(check.opportunity.url, 'http://mirbren.fictional/');
    assert.ok(check.opportunity.issues.length > 0);
  }
});

test('niedostępna strona nie tworzy okazji', async () => {
  const check = await verifyWebsite('https://mirbren.fictional', fakeFetcher({ ok: false, reason: 'type' }));
  assert.equal(check.ok, false);
});
