/**
 * Cloudflare Worker environment bindings and per-request Hono variables.
 *
 * M3 uses local D1 (`DB`), private local R2 (`DOCUMENTS_BUCKET`), and
 * simulated mock payments only (₹0 Zero-Cost Policy).
 */
export interface Bindings {
  /** Cloudflare D1 (SQLite) database binding (local in M2/M3). */
  DB?: D1Database;
  /** Cloudflare R2 private document storage bucket binding (legacy/local compat). */
  DOCUMENTS_BUCKET?: R2Bucket;
  /** Cloudflare KV encrypted short-TTL document staging buffer (M6.2 R2-free). */
  DOCUMENTS_KV?: KVNamespace;
  /** AES-GCM-256 secret used exclusively by KvDocumentStorage (never exposed). */
  DOCUMENT_ENCRYPTION_KEY?: string;
  /** KV staging TTL in seconds (default: 3600 / 1 hour). */
  KV_STAGING_TTL_SECONDS?: string;
  /** Conservative atomic daily KV write cap (default: 800, below 1,000 free limit). */
  DAILY_KV_WRITE_LIMIT?: string;
  /** Per-minute rate limit for authenticated agent station traffic (default: 240). */
  AGENT_RATE_LIMIT_MAX_REQUESTS?: string;
  /** Cloudflare Queue producer for future print job dispatch (M4+). */
  PRINT_JOBS_QUEUE?: Queue;

  /** Deployment environment name: development | staging | production. */
  ENVIRONMENT?: string;
  /** Public API version identifier (e.g. v1). */
  API_VERSION?: string;
  /** Service display name reported by health/version endpoints. */
  APP_NAME?: string;
  /** Comma-separated list of allowed CORS origins for local/staging/prod. */
  CORS_ALLOWED_ORIGINS?: string;

  /** Maximum allowed upload size in bytes (default: 25 MiB). */
  MAX_UPLOAD_SIZE_BYTES?: string;
  /** Upload session TTL in seconds (default: 900 / 15 min). */
  UPLOAD_SESSION_TTL_SECONDS?: string;
  /** Default document retention period in hours (default: 24). */
  DOCUMENT_RETENTION_HOURS?: string;
  /** Fixed-window rate limit max requests (default: 60). */
  RATE_LIMIT_MAX_REQUESTS?: string;
  /** Fixed-window rate limit window length in seconds (default: 60). */
  RATE_LIMIT_WINDOW_SECONDS?: string;

  /** Quote validity TTL in seconds (default: 600 / 10 min). */
  QUOTE_TTL_SECONDS?: string;
  /** Payment provider identifier (always "mock" in M3/M4). */
  PAYMENT_PROVIDER?: string;
  /** Shared secret protecting internal/local admin & processor endpoints. */
  INTERNAL_PROCESSOR_SECRET?: string;
  /** HMAC-SHA256 signing secret for the simulated mock payment webhook. */
  MOCK_PAYMENT_WEBHOOK_SECRET?: string;
  /** AES-GCM-256 master key encrypting station HMAC secrets at rest in D1. */
  STATION_KEY_ENCRYPTION_SECRET?: string;
  /** Agent job lease duration in seconds (default: 120). */
  LEASE_TTL_SECONDS?: string;
}

/** Per-request context variables set by middleware. */
export interface Variables {
  requestId: string;
}

/** Typed Hono environment definition for PrintFlow API. */
export interface AppEnv {
  Bindings: Bindings;
  Variables: Variables;
}

/** Consistent JSON error envelope returned by all error responses. */
export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    requestId: string;
    timestamp: string;
  };
}
