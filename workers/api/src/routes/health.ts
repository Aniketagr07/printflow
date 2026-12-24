import { Hono } from 'hono';
import { PrintFlowRepository } from '../database/repository';
import type { AppEnv } from '../types';

export const healthRoute = new Hono<AppEnv>();

/**
 * GET /health
 * Reports service liveness, environment metadata, binding readiness, and
 * lightweight D1 connectivity check when `DB` is bound.
 */
healthRoute.get('/', async (c) => {
  let databaseStatus: 'unbound' | 'ok' | 'error' = 'unbound';
  if (c.env.DB) {
    try {
      const repo = new PrintFlowRepository(c.env.DB);
      const healthy = await repo.checkHealth();
      databaseStatus = healthy ? 'ok' : 'error';
    } catch {
      databaseStatus = 'error';
    }
  }

  const overallStatus = databaseStatus === 'error' ? 'degraded' : 'ok';

  return c.json(
    {
      status: overallStatus,
      service: c.env.APP_NAME ?? 'PrintFlow API',
      version: c.env.API_VERSION ?? 'v1',
      environment: c.env.ENVIRONMENT ?? 'development',
      timestamp: new Date().toISOString(),
      bindings: {
        database: c.env.DB ? 'bound' : 'unbound',
        databaseHealth: databaseStatus,
        storage: c.env.DOCUMENTS_KV ? 'kv' : c.env.DOCUMENTS_BUCKET ? 'r2' : 'unbound',
        queue: c.env.PRINT_JOBS_QUEUE ? 'bound' : 'unbound',
      },
      limits: {
        maxUploadSizeBytes:
          Number.parseInt(c.env.MAX_UPLOAD_SIZE_BYTES ?? '', 10) || 5 * 1024 * 1024,
      },
    },
    overallStatus === 'ok' ? 200 : 503,
  );
});
