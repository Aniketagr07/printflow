import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../types';

/**
 * Structured JSON request logger middleware.
 *
 * Assigns or propagates an `x-request-id` correlation ID and emits a single
 * structured JSON log entry after the downstream handler finishes.
 */
export const requestLogger = createMiddleware<AppEnv>(async (c, next) => {
  const incomingRequestId = c.req.header('x-request-id')?.trim();
  const requestId =
    incomingRequestId && incomingRequestId.length <= 128
      ? incomingRequestId
      : crypto.randomUUID();

  c.set('requestId', requestId);
  c.header('x-request-id', requestId);

  const startedAt = Date.now();
  await next();
  const durationMs = Date.now() - startedAt;

  const status = c.res.status;
  const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';

  console.log(
    JSON.stringify({
      level,
      type: 'http_request',
      requestId,
      method: c.req.method,
      path: c.req.path,
      status,
      durationMs,
      environment: c.env.ENVIRONMENT ?? 'development',
      timestamp: new Date().toISOString(),
    }),
  );
});
