import { Hono } from 'hono';
import type { AppEnv } from '../types';

export const v1Route = new Hono<AppEnv>();

/**
 * GET /api/v1
 * Returns API version metadata, implemented M2/M3 routes, and planned M4+ route groups.
 */
v1Route.get('/', (c) => {
  return c.json({
    apiVersion: c.env.API_VERSION ?? 'v1',
    status: 'active',
    milestone: 'M3',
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
      'POST /api/v1/documents/:id/process',
      'GET /api/v1/documents/:id/processing',
      'GET /api/v1/shops/:shopId/pricing',
      'POST /api/v1/shops/:shopId/pricing',
      'POST /api/v1/quotes',
      'GET /api/v1/quotes/:id',
      'POST /api/v1/orders',
      'GET /api/v1/orders/:id',
      'POST /api/v1/orders/:id/mock-payment',
      'POST /api/v1/webhooks/mock-payment',
    ],
    plannedRouteGroups: {
      student: [
        'GET /api/v1/shops/:shopId',
        'GET /api/v1/jobs/:jobId/status',
      ],
      payments: [
        'POST /api/v1/payments/create (future real provider decision)',
        'POST /api/v1/payments/webhook (future real provider decision)',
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
