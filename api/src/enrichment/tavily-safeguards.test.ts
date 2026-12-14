import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type pg from 'pg';
import { parseTavilyEnabled, type Config } from '../config.js';
import { registerRoutes } from '../routes.js';

const ADMIN_PASSWORD = 'placeholder-admin-password';
const INGEST_TOKEN = 'i'.repeat(24);
const TAVILY_KEY = 'k'.repeat(24);

function fakePool(): pg.Pool {
  return {
    async query(sql: string) {
      if (sql.includes('SKIP LOCKED')) return { rows: [], rowCount: 0 };
      return { rows: [{ pending: 0, done: 0, failed: 0, with_website: 0, with_email: 0, pending_review: 0 }], rowCount: 1 };
    },
    async connect() {
      throw new Error('połączenie z bazą nie powinno być potrzebne w tym teście');
    },
  } as unknown as pg.Pool;
}

function configWith(overrides: Partial<Config>): Config {
  return {
    adminPassword: ADMIN_PASSWORD,
    ingestToken: INGEST_TOKEN,
    tavilyApiKey: TAVILY_KEY,
    tavilyEnabled: false,
    panelHtmlPath: '/nonexistent',
    ...overrides,
  } as unknown as Config;
}

async function buildApp(config: Config) {
  const app = Fastify();
  registerRoutes(app, fakePool(), config);
  await app.ready();
  return app;
}

const basicAuth = `Basic ${Buffer.from(`admin:${ADMIN_PASSWORD}`).toString('base64')}`;
const bearerAuth = `Bearer ${INGEST_TOKEN}`;

test('TAVILY_ENABLED: brak zmiennej, „false” i inne wartości oznaczają wyłączone', () => {
  assert.equal(parseTavilyEnabled(undefined), false);
  assert.equal(parseTavilyEnabled(''), false);
  assert.equal(parseTavilyEnabled('false'), false);
  assert.equal(parseTavilyEnabled('TRUE'), false);
  assert.equal(parseTavilyEnabled('1'), false);
  assert.equal(parseTavilyEnabled('true'), true);
});

test('wyłączone Tavily: uruchomienie działa bez żadnego żądania do Tavily (w tym /usage)', async (t) => {
  const fetchSpy = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const app = await buildApp(configWith({ tavilyEnabled: false }));

  const response = await app.inject({
    method: 'POST',
    url: '/api/enrichment/run',
    headers: { authorization: bearerAuth },
    payload: { batch_size: 3 },
  });

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().search_provider, null, 'bez dostawcy wyszukiwania');
  assert.equal(response.json().claimed, 0, 'pusta kolejka w tym teście');
  const tavilyCalls = fetchSpy.mock.calls.filter((call) => String(call.arguments[0]).includes('tavily.com'));
  assert.equal(tavilyCalls.length, 0, 'brak żądań do api.tavily.com, w tym /usage');
  await app.close();
});

test('wyłączone Tavily: status nie podaje dostawcy wyszukiwania, mimo że klucz jest zamontowany', async (t) => {
  const fetchSpy = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const app = await buildApp(configWith({ tavilyEnabled: false }));

  const response = await app.inject({ method: 'GET', url: '/api/enrichment/status', headers: { authorization: basicAuth } });

  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().search_provider, null);
  assert.equal(fetchSpy.mock.calls.length, 0);
  await app.close();
});

test('włączone Tavily z kluczem: status podaje dostawcę wyszukiwania', async () => {
  const app = await buildApp(configWith({ tavilyEnabled: true }));

  const response = await app.inject({ method: 'GET', url: '/api/enrichment/status', headers: { authorization: basicAuth } });

  assert.equal(response.statusCode, 200, response.body);
  assert.notEqual(response.json().search_provider, null);
  await app.close();
});

test('/api/enrichment/run odrzuca konto admina (wymagany token ingest, jak w discovery)', async (t) => {
  const fetchSpy = t.mock.method(globalThis, 'fetch', async () => new Response('{}'));
  const app = await buildApp(configWith({ tavilyEnabled: false }));

  const response = await app.inject({
    method: 'POST',
    url: '/api/enrichment/run',
    headers: { authorization: basicAuth },
    payload: { batch_size: 3 },
  });

  assert.equal(response.statusCode, 401, response.body);
  assert.equal(response.json().error.code, 'UNAUTHORIZED');
  assert.equal(fetchSpy.mock.calls.length, 0);
  await app.close();
});

test('/api/enrichment/run z błędnym tokenem ingest jest odrzucany', async () => {
  const app = await buildApp(configWith({ tavilyEnabled: false }));

  const response = await app.inject({
    method: 'POST',
    url: '/api/enrichment/run',
    headers: { authorization: `Bearer ${'x'.repeat(24)}` },
    payload: { batch_size: 1 },
  });

  assert.equal(response.statusCode, 401, response.body);
  await app.close();
});

test('/api/enrichment/run bez żadnej autoryzacji jest odrzucany', async () => {
  const app = await buildApp(configWith({ tavilyEnabled: false }));

  const response = await app.inject({ method: 'POST', url: '/api/enrichment/run', payload: {} });

  assert.equal(response.statusCode, 401, response.body);
  await app.close();
});

test('token ingest nie otwiera endpointów administracyjnych wzbogacania', async () => {
  const app = await buildApp(configWith({ tavilyEnabled: false }));

  const status = await app.inject({ method: 'GET', url: '/api/enrichment/status', headers: { authorization: bearerAuth } });
  const verification = await app.inject({
    method: 'POST',
    url: `/api/companies/${'0'.repeat(8)}-0000-4000-8000-000000000000/contact-verification`,
    headers: { authorization: bearerAuth },
    payload: { action: 'verify' },
  });

  assert.equal(status.statusCode, 401, status.body);
  assert.equal(verification.statusCode, 401, verification.body);
  await app.close();
});

test('discovery nadal przyjmuje token ingest i odrzuca konto admina', async () => {
  const app = await buildApp(configWith({ tavilyEnabled: false }));

  const adminOnly = await app.inject({
    method: 'POST',
    url: '/api/discovery/run',
    headers: { authorization: basicAuth },
    payload: { max_pages: 1 },
  });
  assert.equal(adminOnly.statusCode, 401, 'discovery pozostaje na tokenie ingest');

  // Nieprawidłowe parametry są odrzucane przed jakąkolwiek pracą, więc test nie uruchamia zlecenia.
  const ingestAccepted = await app.inject({
    method: 'POST',
    url: '/api/discovery/run',
    headers: { authorization: bearerAuth },
    payload: { max_pages: 0 },
  });
  assert.equal(ingestAccepted.statusCode, 422, 'token ingest przechodzi autoryzację discovery');
  await app.close();
});
