import Fastify from 'fastify';
import { loadConfig } from './config.js';
import { createPool, runMigrations } from './db.js';
import { registerRoutes } from './routes.js';

const config = loadConfig();
const pool = createPool(config);
await runMigrations(pool, config.migrationsDir);

const app = Fastify({
  logger: {
    level: 'info',
    redact: ['req.headers.authorization', 'req.headers.cookie'],
  },
  bodyLimit: 1_000_000,
  trustProxy: false,
});

app.addHook('onSend', async (_request, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  // Trasa może ustawić własną, węższą politykę (podgląd maila osadzany w panelu); wtedy jej nie nadpisujemy.
  if (!reply.hasHeader('Content-Security-Policy')) {
    reply.header('X-Frame-Options', 'DENY');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    );
  }
  reply.header('Cache-Control', 'no-store');
  return payload;
});

app.setErrorHandler((error: unknown, request, reply) => {
  const message = error instanceof Error ? error.message : 'nieznany błąd';
  request.log.error({ err: message }, 'Błąd obsługi żądania');
  return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Błąd serwera' } });
});

registerRoutes(app, pool, config);

await app.listen({ host: '0.0.0.0', port: config.port });
