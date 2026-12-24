import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const healthRoute = new Hono<AppEnv>();

/**
 * GET /health
 * Reports service liveness, environment metadata, and binding readiness
 * without exposing sensitive configuration or credentials.
 */
healthRoute.get('/', (c) => {
  return c.json({
    status: 'ok',
    service: c.env.APP_NAME ?? 'PrintFlow API',
    version: c.env.API_VERSION ?? 'v1',
    environment: c.env.ENVIRONMENT ?? 'development',
    timestamp: new Date().toISOString(),
    bindings: {
      database: c.env.DB ? 'bound' : 'unbound',
      storage: c.env.DOCUMENTS_BUCKET ? 'bound' : 'unbound',
      queue: c.env.PRINT_JOBS_QUEUE ? 'bound' : 'unbound',
    },
  });
});
