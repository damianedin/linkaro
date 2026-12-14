import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractFacebookUrls, normalizeFacebookUrl, pickFacebookUrl } from './facebook.js';

test('page addresses are stored in one canonical form', () => {
  const cases: Array<[string, string]> = [
    ['facebook.com/bloomhairedi', 'https://www.facebook.com/bloomhairedi'],
    ['https://www.facebook.com/bloomhairedi/', 'https://www.facebook.com/bloomhairedi'],
    ['http://m.facebook.com/bloomhairedi?ref=bookmarks', 'https://www.facebook.com/bloomhairedi'],
    ['https://en-gb.facebook.com/Acme.Cleaning.Ltd/about', 'https://www.facebook.com/Acme.Cleaning.Ltd'],
    ['https://web.facebook.com/pg/mirbren/posts/', 'https://www.facebook.com/mirbren'],
    ['fb.com/acme-joinery-123456789', 'https://www.facebook.com/acme-joinery-123456789'],
    ['https://www.facebook.com/profile.php?id=100063512345678&sk=about', 'https://www.facebook.com/profile.php?id=100063512345678'],
    ['https://www.facebook.com/people/VEXAN-Decor/100089123456789/', 'https://www.facebook.com/people/VEXAN-Decor/100089123456789'],
    ['https://www.facebook.com/#!/oldpage', 'https://www.facebook.com/oldpage'],
    ['  www.facebook.com/examplesservices  ', 'https://www.facebook.com/examplesservices'],
  ];
  for (const [input, expected] of cases) assert.equal(normalizeFacebookUrl(input), expected, input);
});

test('links that are not a company page are rejected', () => {
  for (const input of [
    '',
    'not a url',
    'https://vexbren.fictional/facebook',
    'https://facebook.com.evil.example/acme',
    'https://www.facebook.com/',
    'https://www.facebook.com/sharer/sharer.php?u=https://talbren.fictional',
    'https://www.facebook.com/sharer.php?u=x',
    'https://www.facebook.com/plugins/page.php?href=x',
    'https://www.facebook.com/tr?id=123&ev=PageView',
    'https://www.facebook.com/groups/900001/',
    'https://www.facebook.com/login.php',
    'https://www.facebook.com/profile.php',
    'https://www.facebook.com/profile.php?id=abc',
    'https://www.facebook.com/events/123456789',
    'https://connect.facebook.net/en_GB/sdk.js',
    'javascript:alert(1)',
    'ftp://facebook.com/acme',
    'https://user:placeholder@facebook.com/acme',
  ]) {
    assert.equal(normalizeFacebookUrl(input), null, input);
  }
  assert.equal(normalizeFacebookUrl(null), null);
  assert.equal(normalizeFacebookUrl(undefined), null);
});

test('page links are found in href, JSON-LD and entity-encoded HTML; share buttons are ignored', () => {
  const html = `
    <a href="https://www.facebook.com/sharer/sharer.php?u=https%3A%2F%duncor.fictional">Share</a>
    <a href="https://www.facebook.com/brenval" class="social">Facebook</a>
    <script type="application/ld+json">{"sameAs":["https:\\/\\/www.facebook.com\\/brenval\\/"]}</script>
    <a href="https&#58;//m.facebook.com/brenval?ref=footer">fb</a>`;
  assert.deepEqual(extractFacebookUrls(html), [{ url: 'https://www.facebook.com/brenval', count: 3 }]);
});

test('the most linked page wins across pages (company page over a one-off web-agency credit)', () => {
  const home = '<a href="https://facebook.com/brenval">f</a><footer>Site by <a href="https://facebook.com/webagency">X</a></footer>';
  const contact = '<a href="https://www.facebook.com/brenval/">Message us</a>';
  assert.equal(pickFacebookUrl([home, contact]), 'https://www.facebook.com/brenval');
  assert.equal(pickFacebookUrl(['<p>no social links</p>']), null);
  assert.equal(pickFacebookUrl([]), null);
});
