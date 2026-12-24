import { createMiddleware } from 'hono/factory';
import type { ApiErrorResponse, AppEnv } from '../types';

interface RateLimitBucket {
  count: number;
  resetAtMs: number;
}

const DEFAULT_MAX_REQUESTS = 60;
const DEFAULT_WINDOW_SECONDS = 60;

/**
 * Lightweight fixed-window in-memory rate-limit middleware foundation (M2).
 *
 * NOTE: Cloudflare Workers isolates are ephemeral and per-location, so an
 * in-memory Map is suitable for local development and single-isolate tests only.
 * Production deployments should back this with Cloudflare WAF rate limiting or
 * a Durable Object / KV counter.
 */
export interface RateLimiterOptions {
  limitEnvKey?: 'RATE_LIMIT_MAX_REQUESTS' | 'AGENT_RATE_LIMIT_MAX_REQUESTS';
  defaultMax?: number;
}

export function createRateLimiter(bucketName: string, options: RateLimiterOptions = {}) {
  const buckets = new Map<string, RateLimitBucket>();

  return createMiddleware<AppEnv>(async (c, next) => {
    const rawLimit =
      options.limitEnvKey === 'AGENT_RATE_LIMIT_MAX_REQUESTS'
        ? c.env.AGENT_RATE_LIMIT_MAX_REQUESTS
        : c.env.RATE_LIMIT_MAX_REQUESTS;
    const maxRequests = Math.max(
      1,
      Number.parseInt(rawLimit ?? '', 10) || options.defaultMax || DEFAULT_MAX_REQUESTS,
    );
    const windowSeconds = Math.max(
      1,
      Number.parseInt(c.env.RATE_LIMIT_WINDOW_SECONDS ?? '', 10) || DEFAULT_WINDOW_SECONDS,
    );
    const windowMs = windowSeconds * 1000;

    const clientIp =
      c.req.header('cf-connecting-ip')?.trim() ||
      c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
      'local';
    const key = `${bucketName}:${clientIp}`;
    const now = Date.now();

    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAtMs) {
      bucket = { count: 0, resetAtMs: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, maxRequests - bucket.count);
    c.header('X-RateLimit-Limit', String(maxRequests));
    c.header('X-RateLimit-Remaining', String(remaining));

    if (bucket.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAtMs - now) / 1000));
      c.header('Retry-After', String(retryAfterSec));
      const body: ApiErrorResponse = {
        error: {
          code: 'RATE_LIMITED',
          message: `Rate limit exceeded. Retry in ${retryAfterSec} seconds.`,
          requestId: c.get('requestId') ?? crypto.randomUUID(),
          timestamp: new Date().toISOString(),
        },
      };
      return c.json(body, 429);
    }

    await next();
  });
}
