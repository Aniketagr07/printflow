-- PrintFlow M6: Student Order Security, Automatic Processing Queue & Safe Dispatch
-- Migration: 0005_m6_security_auto_processing.sql
--
-- Additive migration (does NOT modify 0001, 0002, 0003, or 0004).
-- Security invariants:
--   - Raw student order access tokens are NEVER stored in D1 (SHA-256 hash only).
--   - One active access token row per order (supports expiry and revocation).
--   - One document_processing_jobs row per document (UNIQUE document_id).

CREATE TABLE IF NOT EXISTS student_access_tokens (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE,
    shop_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_student_access_tokens_order
    ON student_access_tokens (order_id);
CREATE INDEX IF NOT EXISTS idx_student_access_tokens_expires
    ON student_access_tokens (expires_at);

CREATE TABLE IF NOT EXISTS document_processing_jobs (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL UNIQUE,
    shop_id TEXT NOT NULL,
    document_sha256 TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED', 'LEASED', 'VALIDATED', 'REJECTED', 'FAILED')),
    claimed_by_station_id TEXT,
    lease_token_hash TEXT,
    lease_expires_at TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    result_hash TEXT,
    error_code TEXT,
    error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (document_id) REFERENCES documents (id) ON DELETE RESTRICT,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT,
    FOREIGN KEY (claimed_by_station_id) REFERENCES stations (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_doc_proc_jobs_dispatch
    ON document_processing_jobs (shop_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_doc_proc_jobs_lease_expiry
    ON document_processing_jobs (lease_expires_at);
