/**
 * Cloudflare Worker environment bindings and per-request Hono variables.
 *
 * M0 keeps infrastructure bindings optional so the API runs cleanly in
 * local development and automated tests before D1, R2, and Queues are wired.
 */
export interface Bindings {
  /** Cloudflare D1 (SQLite) database binding (wired in M1+). */
  DB?: D1Database;
  /** Cloudflare R2 private document storage bucket binding (wired in M1+). */
  DOCUMENTS_BUCKET?: R2Bucket;
  /** Cloudflare Queue producer for print job dispatch (wired in M2+). */
  PRINT_JOBS_QUEUE?: Queue;

  /** Deployment environment name: development | staging | production. */
  ENVIRONMENT?: string;
  /** Public API version identifier (e.g. v1). */
  API_VERSION?: string;
  /** Service display name reported by health/version endpoints. */
  APP_NAME?: string;
  /** Comma-separated list of allowed CORS origins for local/staging/prod. */
  CORS_ALLOWED_ORIGINS?: string;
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
