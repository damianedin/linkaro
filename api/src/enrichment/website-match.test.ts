import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidateHosts, confirmSite, isBlockedSiteHost, selectContactUrls } from './website-match.js';

test('candidate hosts come from the company name with stopwords and legal suffixes removed', () => {
  const hosts = candidateHosts('ZANBREN BRENCOR LIMITED');
  assert.deepEqual(hosts, ['zanbrenbrencor.co.uk', 'zanbrenbrencor.com', 'zanbrenbrencor.uk', 'zanbren-brencor.co.uk', 'zanbren-brencor.com', 'zanbren-brencor.uk']);
});

test('candidate hosts are empty for unusable or overly long names', () => {
  assert.deepEqual(candidateHosts('LTD'), []);
  assert.deepEqual(candidateHosts('A B C D E F G H'), []);
});

test('an empty registered number never confirms a site', () => {
  assert.equal(
    confirmSite({ html: page('<p>zanbren Ltd, Glasgow G1 1AA</p>'), companyName: 'zanbren Ltd', companyNumber: '', postcodeRaw: 'G1 1AA' })?.level,
    'probable',
  );
});

test('katalogi i agregatory z listy 2026-12-07 nie są nigdy oficjalną stroną (także subdomeny)', () => {
  for (const host of ['tavily.com', 'www.tavily.com', 'tinyvex.fictional', 'www.brittvex.fictional', 'www.electvex.fictional', 'clearvex.fictional', 'energyvex.fictional', 'directory.dunbrenpress.fictional', 'livingston.cylexvex.fictional', 'cylexvex.fictional', 'open.endvex.fictional', 'www.192.com']) {
    assert.equal(isBlockedSiteHost(host), true, host);
  }
  assert.equal(isBlockedSiteHost('talcor.fictional'), false);
});

test('katalogi z przeglądu 2026-12-07 (companieshousemanager, fileclerk, tracxn, …) są blokowane także jako subdomeny', () => {
  const blocked = [
    'housevex.fictional',
    'filevex.fictional',
    'tracxn.com',
    'marketvex.fictional',
    'globalvex.fictional',
    'nextdoor.co.uk',
    'cleanvex.fictional',
    'industrivex.fictional',
    'brenmaids.fictional',
    'gbrivex.fictional',
    'dnb.com',
  ];
  for (const domain of blocked) {
    assert.equal(isBlockedSiteHost(domain), true, domain);
    assert.equal(isBlockedSiteHost(`www.${domain}`), true, `www.${domain}`);
    assert.equal(isBlockedSiteHost(`uk.${domain}`), true, `uk.${domain}`);
  }
  assert.equal(isBlockedSiteHost('vexcor.fictional'), false);
  assert.equal(isBlockedSiteHost('roscor.fictional'), false);
});

test('directories and social networks are never accepted as the official site', () => {
  assert.equal(isBlockedSiteHost('www.facebook.com'), true);
  assert.equal(isBlockedSiteHost('find-and-update.company-information.service.gov.uk'), true);
  assert.equal(isBlockedSiteHost('sparbren.fictional'), false);
});

const page = (body: string) => `<html><head><title>zanbren Ltd</title></head><body>${body}</body></html>`;

test('confirmed: company name and registered number appear on the page', () => {
  const result = confirmSite({
    html: page('<footer>zanbren Limited. Registered in England and Wales No. SC900001</footer>'),
    companyName: 'zanbren Ltd',
    companyNumber: 'SC900001',
    postcodeRaw: 'G1 1AA',
  });
  assert.equal(result?.level, 'confirmed');
  assert.equal(result?.evidence.companyNumberOnPage, true);
});

test('probable: name and registered postcode without the number', () => {
  const result = confirmSite({
    html: page('<p>zanbren Ltd, Glasgow G1 1AA</p>'),
    companyName: 'zanbren Ltd',
    companyNumber: 'SC900001',
    postcodeRaw: 'G11AA',
  });
  assert.equal(result?.level, 'probable');
});

test('no confirmation when only the name matches or the number is a substring of another number', () => {
  assert.equal(
    confirmSite({ html: page('<p>zanbren Ltd</p>'), companyName: 'zanbren Ltd', companyNumber: 'SC900001', postcodeRaw: 'G1 1AA' }),
    null,
  );
  assert.equal(
    confirmSite({ html: page('<p>zanbren Ltd 1234567890</p>'), companyName: 'zanbren Ltd', companyNumber: '900001', postcodeRaw: null }),
    null,
  );
});

test('contact URLs are same-host only and capped; fallback paths fill gaps', () => {
  const home = new URL('https://sparbren.fictional/');
  const html = `
    <a href="/contact-us">Contact</a>
    <a href="https://facebook.com/clean">Contact on Facebook</a>
    <a href="https://www.sparbren.fictional/about">About us</a>
    <a href="mailto:info@sparbren.fictional">Email</a>
    <a href="/services">Services</a>`;
  const urls = selectContactUrls(html, home).map((u) => u.href);
  assert.deepEqual(urls.slice(0, 2), ['https://sparbren.fictional/contact-us', 'https://www.sparbren.fictional/about']);
  assert.ok(urls.length <= 4);
  assert.ok(urls.every((u) => u.includes('sparbren.fictional')));
});

const groupPage = (body: string) => `<html><head><title>Varnock Group</title></head><body>${body}</body></html>`;

test('poprawne confirmed: numer badanej firmy występuje obok jej nazwy', () => {
  const result = confirmSite({
    html: groupPage('<h1>corval</h1><footer>corval, registered in Scotland No. SC900003</footer>'),
    companyName: 'CORVAL',
    companyNumber: 'SC900003',
    postcodeRaw: 'PH22 1ST',
  });
  assert.equal(result?.level, 'confirmed');
  assert.equal(result?.evidence.numberNearName, true);
});

test('błędny numer spółki zależnej: strona grupy z nazwą grupy i numerem innej firmy nie jest confirmed', () => {
  const html = groupPage(
    '<h1>Varnock Group</h1><p>Our subsidiary mirval Ltd, Aviemore PH22 1ST, registered No. SC900007</p>',
  );
  const result = confirmSite({ html, companyName: 'VARNOCK GROUP LTD', companyNumber: 'SC900003', postcodeRaw: null });
  assert.equal(result, null, 'brak numeru badanej firmy i brak kodu pocztowego: brak potwierdzenia');

  const withPostcode = confirmSite({ html, companyName: 'VARNOCK GROUP LTD', companyNumber: 'SC900003', postcodeRaw: 'PH22 1ST' });
  assert.equal(withPostcode?.level, 'probable', 'nazwa + kod pocztowy: tylko ręczna weryfikacja, nigdy confirmed');
  assert.equal(withPostcode?.evidence.companyNumberOnPage, false);
});

test('błędny numer spółki zależnej: numer nieswojej firmy nie uzupełnia dowodu nazwy', () => {
  const html = groupPage('<h1>mirval Ltd</h1><p>Part of Varnock Group. Company no SC900007</p>');
  const result = confirmSite({ html, companyName: 'VARNOCK GROUP LTD', companyNumber: 'SC900003', postcodeRaw: null });
  assert.equal(result, null);
});

test('numer badanej firmy daleko od jej nazwy nie wystarcza do confirmed (wiązanie w oknie)', () => {
  const filler = 'lorem ipsum dolor sit amet '.repeat(12);
  const html = groupPage(`<h1>zanbren Ltd, Glasgow G1 1AA</h1><p>${filler}</p><footer>Registered No SC900001</footer>`);
  const result = confirmSite({ html, companyName: 'zanbren Ltd', companyNumber: 'SC900001', postcodeRaw: 'G1 1AA' });
  assert.equal(result?.level, 'probable', 'numer daleko od nazwy: nie confirmed, pozostaje ręczna weryfikacja');
  assert.equal(result?.evidence.companyNumberOnPage, true);
  assert.equal(result?.evidence.numberNearName, false);
});
