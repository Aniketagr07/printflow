import type { ErrorHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ApiErrorResponse, AppEnv } from '../types';

/**
 * Centralized error handler for PrintFlow API.
 *
 * Returns a consistent JSON error payload and guarantees stack traces and
 * internal error details are never leaked to clients (especially in production).
 */
export const errorHandler: ErrorHandler<AppEnv> = (err, c) => {
  const requestId = c.get('requestId') ?? crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const environment = c.env.ENVIRONMENT ?? 'development';
  const isProduction = environment === 'production';

  if (err instanceof HTTPException) {
    const status = err.status as ContentfulStatusCode;
    const body: ApiErrorResponse = {
      error: {
        code: status === 404 ? 'NOT_FOUND' : status >= 500 ? 'INTERNAL_ERROR' : 'HTTP_ERROR',
        message: status >= 500 && isProduction ? 'An unexpected error occurred.' : err.message,
        requestId,
        timestamp,
      },
    };
    return c.json(body, status);
  }

  console.error(
    JSON.stringify({
      level: 'error',
      type: 'unhandled_error',
      requestId,
      method: c.req.method,
      path: c.req.path,
      environment,
      message: err.message,
      // Stack traces stay strictly in server-side logs and are omitted in prod logs if needed.
      ...(isProduction ? {} : { stack: err.stack }),
      timestamp,
    }),
  );

  const body: ApiErrorResponse = {
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred.',
      requestId,
      timestamp,
    },
  };

  return c.json(body, 500);
};
