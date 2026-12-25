import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { errorHandler } from './middleware/errorHandler';
import { requestLogger } from './middleware/requestLogger';
import { agentRoute } from './routes/agent';
import { collectionRoute } from './routes/collection';
import { healthRoute } from './routes/health';
import { m3Route } from './routes/m3';
import { uploadSessionsRoute } from './routes/uploadSessions';
import { v1Route } from './routes/v1';
import { validateRuntimeEnv } from './security/envValidation';
import type { ApiErrorResponse, AppEnv, Bindings } from './types';

const DEFAULT_LOCAL_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

/**
 * Resolves allowed CORS origins from the Worker environment.
 * Fails closed to local dev origins when unset; avoids wildcard origins.
 */
function parseAllowedOrigins(raw?: string): string[] {
  if (!raw) return DEFAULT_LOCAL_ORIGINS;
  const parsed = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : DEFAULT_LOCAL_ORIGINS;
}

/**
 * Builds and configures the PrintFlow Hono application.
 */
export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', requestLogger);

  // Fail-closed environment validation guard (M6.3.1): never reveals secret values.
  app.use('*', async (c, next) => {
    const check = validateRuntimeEnv(c.env);
    if (!check.ok) {
      const body: ApiErrorResponse = {
        error: {
          code: 'MISCONFIGURED_ENVIRONMENT',
          message: `Environment configuration invalid: ${check.issues.join('; ')}`,
          requestId: c.get('requestId') ?? crypto.randomUUID(),
          timestamp: new Date().toISOString(),
        },
      };
      return c.json(body, 503);
    }
    await next();
    if ((c.env.ENVIRONMENT ?? '').trim().toLowerCase() === 'staging') {
      c.header('X-Robots-Tag', 'noindex, nofollow');
    }
  });

  // Strict origin-allowlisted CORS (no wildcard origins).
  app.use(
    '*',
    cors({
      origin: (origin, c) => {
        const allowed = parseAllowedOrigins(c.env.CORS_ALLOWED_ORIGINS);
        return origin && allowed.includes(origin) ? origin : '';
      },
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: true,
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-Request-Id',
        'X-Shop-Id',
        'X-Internal-Adapter-Key',
        'X-Mock-Payment-Signature',
        'X-Station-Id',
        'X-Credential-Id',
        'X-Request-Timestamp',
        'X-Request-Nonce',
        'X-Body-SHA256',
        'X-Station-Signature',
        'X-Lease-Token',
        'X-Download-Token',
      ],
      exposeHeaders: ['X-Request-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'Retry-After'],
      maxAge: 600,
    }),
  );

  app.route('/health', healthRoute);
  app.route('/api/v1', v1Route);
  app.route('/api/v1/upload-sessions', uploadSessionsRoute);
  app.route('/api/v1', m3Route);
  app.route('/api/v1', agentRoute);
  app.route('/api/v1', collectionRoute);

  app.notFound((c) => {
    const body: ApiErrorResponse = {
      error: {
        code: 'NOT_FOUND',
        message: `Route not found: ${c.req.method} ${c.req.path}`,
        requestId: c.get('requestId') ?? crypto.randomUUID(),
        timestamp: new Date().toISOString(),
      },
    };
    return c.json(body, 404);
  });

  app.onError(errorHandler);

  return app;
}

export const app = createApp();

export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Bindings>;
