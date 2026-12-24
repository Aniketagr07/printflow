import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const v1Route = new Hono<AppEnv>();

/**
 * GET /api/v1
 * Returns API version metadata, implemented M2 routes, and planned M3+ route groups.
 */
v1Route.get('/', (c) => {
  return c.json({
    apiVersion: c.env.API_VERSION ?? 'v1',
    status: 'active',
    milestone: 'M2',
    service: c.env.APP_NAME ?? 'PrintFlow API',
    timestamp: new Date().toISOString(),
    implementedRoutes: [
      'GET /health',
      'GET /api/v1',
      'POST /api/v1/upload-sessions',
      'PUT /api/v1/upload-sessions/:id/upload',
      'POST /api/v1/upload-sessions/:id/complete',
      'GET /api/v1/upload-sessions/:id',
      'POST /api/v1/upload-sessions/:id/preflight',
      'DELETE /api/v1/upload-sessions/:id',
    ],
    plannedRouteGroups: {
      student: [
        'GET /api/v1/shops/:shopId',
        'POST /api/v1/documents',
        'POST /api/v1/documents/:documentId/preflight',
        'POST /api/v1/quotes',
        'POST /api/v1/jobs',
        'GET /api/v1/jobs/:jobId/status',
      ],
      payments: [
        'POST /api/v1/payments/create',
        'POST /api/v1/payments/webhook',
        'GET /api/v1/payments/:paymentId',
      ],
      agent: [
        'POST /api/v1/agent/register',
        'POST /api/v1/agent/heartbeat',
        'GET /api/v1/agent/config',
        'POST /api/v1/agent/printers/sync',
        'POST /api/v1/agent/documents/claim',
        'POST /api/v1/agent/documents/:id/result',
        'POST /api/v1/agent/jobs/claim',
        'POST /api/v1/agent/jobs/:id/ack',
        'POST /api/v1/agent/jobs/:id/status',
        'POST /api/v1/agent/jobs/:id/failure',
      ],
      hardware: [
        'GET /api/v1/agent/lockers',
        'POST /api/v1/agent/lockers/:id/unlock',
        'POST /api/v1/agent/lockers/:id/status',
      ],
    },
  });
});
