import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PoliteFetcher } from './fetcher.js';
import { UnsafeUrlError } from './url-guard.js';

type Route = (url: URL) => Response | Promise<Response>;

/** Fałszywy fetch: trasy po pełnym URL; nieznane adresy zwracają 404. Zapamiętuje odwiedzone adresy. */
function fakeFetch(routes: Record<string, Route>) {
  const visited: string[] = [];
  const impl = async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    visited.push(url.href);
    const route = routes[url.href];
    return route ? route(url) : new Response('not found', { status: 404 });
  };
  return { impl: impl as typeof fetch, visited };
}

const html = (body: string) => new Response(`<html><body>${body}</body></html>`, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
const publicOnly = async () => undefined;

const fetcherWith = (impl: typeof fetch, extra: Partial<ConstructorParameters<typeof PoliteFetcher>[0]> = {}) =>
  new PoliteFetcher({ fetchImpl: impl, minIntervalMs: 0, resolve: publicOnly, ...extra });

test('returns HTML for an allowed public page', async () => {
  const { impl } = fakeFetch({ 'https://corbren.fictional/': () => html('<p>hi</p>') });
  const result = await fetcherWith(impl).fetchHtml(new URL('https://corbren.fictional/'));
  assert.equal(result.ok, true);
  if (result.ok) assert.match(result.html, /hi/);
});

test('respects robots.txt disallow before requesting the page', async () => {
  const { impl, visited } = fakeFetch({
    'https://corbren.fictional/robots.txt': () => new Response('User-agent: *\nDisallow: /contact', { status: 200, headers: { 'content-type': 'text/plain' } }),
    'https://corbren.fictional/contact': () => html('<p>secret</p>'),
  });
  const result = await fetcherWith(impl).fetchHtml(new URL('https://corbren.fictional/contact'));
  assert.deepEqual(result, { ok: false, reason: 'robots' });
  assert.equal(visited.includes('https://corbren.fictional/contact'), false);
});

test('robots.txt 403 is unavailable (RFC 9309): the homepage is still fetched', async () => {
  const { impl, visited } = fakeFetch({
    'https://corbren.fictional/robots.txt': () => new Response('forbidden', { status: 403 }),
    'https://corbren.fictional/': () => html('<p>x</p>'),
  });
  const result = await fetcherWith(impl).fetchHtml(new URL('https://corbren.fictional/'));
  assert.equal(result.ok, true);
  assert.equal(visited.includes('https://corbren.fictional/'), true);
});

test('robots.txt 404 is unavailable: the homepage is fetched', async () => {
  const { impl } = fakeFetch({ 'https://corbren.fictional/': () => html('<p>x</p>') });
  assert.equal((await fetcherWith(impl).fetchHtml(new URL('https://corbren.fictional/'))).ok, true);
});

test('robots.txt 500 is fail-safe: disallow, with its HTTP status', async () => {
  const { impl } = fakeFetch({
    'https://corbren.fictional/robots.txt': () => new Response('oops', { status: 500 }),
    'https://corbren.fictional/': () => html('<p>x</p>'),
  });
  assert.deepEqual(await fetcherWith(impl).fetchHtml(new URL('https://corbren.fictional/')), { ok: false, reason: 'robots', httpStatus: 500 });
});

test('robots.txt timeout or network error is fail-safe: disallow', async () => {
  for (const err of [Object.assign(new Error('t'), { name: 'TimeoutError' }), new TypeError('fetch failed')]) {
    const impl = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === '/robots.txt') throw err;
      return html('<p>x</p>');
    }) as typeof fetch;
    assert.deepEqual(await fetcherWith(impl).fetchHtml(new URL('https://corbren.fictional/')), { ok: false, reason: 'robots' });
  }
});

test('a robots.txt server error (500) is reported with its HTTP status', async () => {
  const { impl } = fakeFetch({
    'https://corbren.fictional/robots.txt': () => new Response('oops', { status: 500 }),
    'https://corbren.fictional/': () => html('<p>x</p>'),
  });
  const result = await fetcherWith(impl).fetchHtml(new URL('https://corbren.fictional/'));
  assert.deepEqual(result, { ok: false, reason: 'robots', httpStatus: 500 });
});

test('a redirect into a private host is refused (SSRF guard re-checks every hop)', async () => {
  const resolve = async (hostname: string) => {
    if (hostname === 'internal.vexbren.fictional') throw new UnsafeUrlError('private');
  };
  const { impl, visited } = fakeFetch({
    'https://corbren.fictional/': () => new Response(null, { status: 302, headers: { location: 'https://internal.vexbren.fictional/admin' } }),
  });
  const result = await fetcherWith(impl, { resolve }).fetchHtml(new URL('https://corbren.fictional/'));
  assert.deepEqual(result, { ok: false, reason: 'unsafe' });
  assert.equal(visited.includes('https://internal.vexbren.fictional/admin'), false);
});

test('redirect loops stop after the hop limit', async () => {
  const { impl } = fakeFetch({
    'https://corbren.fictional/': () => new Response(null, { status: 301, headers: { location: 'https://corbren.fictional/' } }),
  });
  const result = await fetcherWith(impl).fetchHtml(new URL('https://corbren.fictional/'));
  assert.deepEqual(result, { ok: false, reason: 'status' });
});

test('non-HTML content and HTTP errors are reported, not parsed', async () => {
  const pdf = fakeFetch({ 'https://corbren.fictional/': () => new Response('%PDF', { status: 200, headers: { 'content-type': 'application/pdf' } }) });
  assert.deepEqual(await fetcherWith(pdf.impl).fetchHtml(new URL('https://corbren.fictional/')), { ok: false, reason: 'type' });
  const broken = fakeFetch({ 'https://corbren.fictional/': () => new Response('x', { status: 500 }) });
  assert.deepEqual(await fetcherWith(broken.impl).fetchHtml(new URL('https://corbren.fictional/')), { ok: false, reason: 'status', httpStatus: 500 });
});

test('bodies above the byte cap are rejected', async () => {
  const big = 'a'.repeat(5_000);
  const { impl } = fakeFetch({ 'https://corbren.fictional/': () => html(big) });
  const result = await fetcherWith(impl, { maxBytes: 1_000 }).fetchHtml(new URL('https://corbren.fictional/'));
  assert.deepEqual(result, { ok: false, reason: 'size' });
});
