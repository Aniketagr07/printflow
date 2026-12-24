import { describe, expect, it } from 'vitest';
import { app } from '../src/index';
import type { Bindings } from '../src/types';
import { createTestD1 } from './helpers/localBindings';

const testEnv: Bindings = {
  ENVIRONMENT: 'test',
  API_VERSION: 'v1',
  APP_NAME: 'PrintFlow API',
  CORS_ALLOWED_ORIGINS: 'http://localhost:5173',
};

describe('PrintFlow API health & version routes', () => {
  it('GET /health returns structured service status and binding states', async () => {
    const res = await app.request('/health', { method: 'GET' }, testEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBeTruthy();

    const body = (await res.json()) as {
      status: string;
      service: string;
      version: string;
      environment: string;
      timestamp: string;
      bindings: {
        database: string;
        databaseHealth: string;
        storage: string;
        queue: string;
      };
    };

    expect(body.status).toBe('ok');
    expect(body.service).toBe('PrintFlow API');
    expect(body.version).toBe('v1');
    expect(body.environment).toBe('test');
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
    expect(body.bindings).toEqual({
      database: 'unbound',
      databaseHealth: 'unbound',
      storage: 'unbound',
      queue: 'unbound',
    });
  });

  it('GET /health verifies bound D1 connectivity', async () => {
    const { db } = createTestD1();
    const res = await app.request('/health', { method: 'GET' }, { ...testEnv, DB: db });
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      status: string;
      bindings: { database: string; databaseHealth: string };
    };
    expect(body.status).toBe('ok');
    expect(body.bindings.database).toBe('bound');
    expect(body.bindings.databaseHealth).toBe('ok');
  });

  it('GET /health falls back cleanly when environment bindings are omitted', async () => {
    const res = await app.request('/health', { method: 'GET' }, {});
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      status: string;
      service: string;
      version: string;
      environment: string;
    };

    expect(body.status).toBe('ok');
    expect(body.service).toBe('PrintFlow API');
    expect(body.version).toBe('v1');
    expect(body.environment).toBe('development');
  });

  it('GET /api/v1 returns API version, implemented M2 routes, and planned route groups', async () => {
    const res = await app.request('/api/v1', { method: 'GET' }, testEnv);
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      apiVersion: string;
      status: string;
      milestone: string;
      implementedRoutes: string[];
      plannedRouteGroups: Record<string, string[]>;
    };

    expect(body.apiVersion).toBe('v1');
    expect(body.status).toBe('active');
    expect(body.milestone).toBe('M2');
    expect(body.implementedRoutes).toContain('POST /api/v1/upload-sessions');
    expect(Object.keys(body.plannedRouteGroups)).toEqual([
      'student',
      'payments',
      'agent',
      'hardware',
    ]);
  });

  it('returns consistent JSON 404 envelope for unknown routes', async () => {
    const res = await app.request('/api/v1/does-not-exist', { method: 'GET' }, testEnv);
    expect(res.status).toBe(404);

    const body = (await res.json()) as {
      error: {
        code: string;
        message: string;
        requestId: string;
        timestamp: string;
      };
    };

    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.requestId).toBeTruthy();
    expect(Number.isNaN(Date.parse(body.error.timestamp))).toBe(false);
  });
});
