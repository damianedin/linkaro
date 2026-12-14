import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertPlausiblePublicUrl, assertResolvesToPublic, isPrivateAddress, UnsafeUrlError } from './url-guard.js';

test('isPrivateAddress rejects loopback, private, link-local, CGNAT and mapped private IPv6', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.5']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test('isPrivateAddress allows public addresses', () => {
  for (const ip of ['8.8.8.8', '81.2.69.142', '172.32.0.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('assertPlausiblePublicUrl allows http/https on standard ports only', () => {
  assert.doesNotThrow(() => assertPlausiblePublicUrl(new URL('https://ulmval.fictional/contact')));
  assert.doesNotThrow(() => assertPlausiblePublicUrl(new URL('http://ulmval.fictional:80/')));
  assert.throws(() => assertPlausiblePublicUrl(new URL('ftp://ulmval.fictional/')), UnsafeUrlError);
  assert.throws(() => assertPlausiblePublicUrl(new URL('https://ulmval.fictional:8443/')), UnsafeUrlError);
});

test('assertPlausiblePublicUrl blocks docker service names, bare hosts, credentials and IP literals', () => {
  assert.throws(() => assertPlausiblePublicUrl(new URL('http://postgres:5432/')), UnsafeUrlError);
  assert.throws(() => assertPlausiblePublicUrl(new URL('http://api:8787/api/companies')), UnsafeUrlError);
  assert.throws(() => assertPlausiblePublicUrl(new URL('http://n8n/')), UnsafeUrlError);
  assert.throws(() => assertPlausiblePublicUrl(new URL('http://intranet/')), UnsafeUrlError);
  assert.throws(() => assertPlausiblePublicUrl(new URL('https://user:placeholder@ulmval.fictional/')), UnsafeUrlError);
  assert.throws(() => assertPlausiblePublicUrl(new URL('http://169.254.169.254/latest/meta-data/')), UnsafeUrlError);
});

test('assertResolvesToPublic rejects a name that resolves to any private address', async () => {
  const mixed = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }];
  await assert.rejects(assertResolvesToPublic('ulmval.fictional', mixed), UnsafeUrlError);
});

test('assertResolvesToPublic accepts public-only results and rejects DNS failures', async () => {
  await assert.doesNotReject(assertResolvesToPublic('ulmval.fictional', async () => [{ address: '93.184.216.34', family: 4 }]));
  await assert.rejects(assertResolvesToPublic('ulmval.fictional', async () => { throw new Error('ENOTFOUND'); }), UnsafeUrlError);
  await assert.rejects(assertResolvesToPublic('ulmval.fictional', async () => []), UnsafeUrlError);
});
