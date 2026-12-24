/**
 * Cloudflare Worker environment bindings and per-request Hono variables.
 *
 * M2 wires optional local D1 (`DB`) and private R2 (`DOCUMENTS_BUCKET`) bindings
 * with clean fallbacks so unit tests and M0 checks continue to run cleanly.
 */
export interface Bindings {
  /** Cloudflare D1 (SQLite) database binding (local in M2). */
  DB?: D1Database;
  /** Cloudflare R2 private document storage bucket binding (local in M2). */
  DOCUMENTS_BUCKET?: R2Bucket;
  /** Cloudflare Queue producer for print job dispatch (wired in M3+). */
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
