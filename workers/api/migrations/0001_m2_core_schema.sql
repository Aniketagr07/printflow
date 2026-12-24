-- PrintFlow M2 Core Database Schema (Cloudflare D1 / SQLite)
-- Migration: 0001_m2_core_schema.sql
--
-- Scope (M2 ONLY):
--   shops, upload_sessions, documents, audit_logs
--
-- Conventions:
--   - All primary keys are opaque TEXT UUID/ULID-style IDs generated server-side.
--   - All timestamps are ISO-8601 UTC strings (TEXT).
--   - Enforce foreign keys via PRAGMA foreign_keys = ON.
--   - Never store raw bearer upload tokens; store SHA-256 hex digest only.
--   - Never store raw uploaded file bytes in D1; objects live privately in R2.
--
-- Rollback consideration:
--   Non-destructive additive migration. Rollback in local dev resets local D1 state.

CREATE TABLE IF NOT EXISTS shops (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'PAUSED', 'DISABLED')),
    currency TEXT NOT NULL DEFAULT 'INR',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS upload_sessions (
    id TEXT PRIMARY KEY,
    shop_id TEXT NOT NULL,
    document_id TEXT NOT NULL UNIQUE,
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'CREATED'
        CHECK (status IN (
            'CREATED',
            'UPLOADING',
            'UPLOADED',
            'VALIDATING',
            'READY',
            'REJECTED',
            'EXPIRED',
            'DELETED'
        )),
    expected_size_bytes INTEGER NOT NULL CHECK (expected_size_bytes > 0),
    expected_mime_type TEXT NOT NULL,
    display_name TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    actual_size_bytes INTEGER CHECK (actual_size_bytes IS NULL OR actual_size_bytes >= 0),
    detected_mime_type TEXT,
    sha256_hex TEXT,
    expires_at TEXT NOT NULL,
    uploaded_at TEXT,
    completed_at TEXT,
    preflight_at TEXT,
    deleted_at TEXT,
    rejection_code TEXT,
    rejection_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_upload_sessions_shop_id
    ON upload_sessions (shop_id);
CREATE INDEX IF NOT EXISTS idx_upload_sessions_status
    ON upload_sessions (status);
CREATE INDEX IF NOT EXISTS idx_upload_sessions_expires_at
    ON upload_sessions (expires_at);

CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    shop_id TEXT NOT NULL,
    upload_session_id TEXT NOT NULL UNIQUE,
    object_key TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    expected_mime_type TEXT NOT NULL,
    detected_mime_type TEXT,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    sha256_hex TEXT,
    status TEXT NOT NULL DEFAULT 'UPLOADING'
        CHECK (status IN (
            'UPLOADING',
            'UPLOADED',
            'VALIDATING',
            'READY',
            'REJECTED',
            'DELETED'
        )),
    -- Always NULL in M2 screening: client-supplied page counts are never trusted.
    -- Authoritative page_count is populated later by the isolated agent PDF validator.
    page_count INTEGER CHECK (page_count IS NULL OR page_count > 0),
    preflight_result_json TEXT,
    retention_expires_at TEXT NOT NULL,
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT,
    FOREIGN KEY (upload_session_id) REFERENCES upload_sessions (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_documents_shop_id
    ON documents (shop_id);
CREATE INDEX IF NOT EXISTS idx_documents_status
    ON documents (status);
CREATE INDEX IF NOT EXISTS idx_documents_retention_expires_at
    ON documents (retention_expires_at);

CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    shop_id TEXT,
    actor_type TEXT NOT NULL
        CHECK (actor_type IN ('STUDENT', 'SYSTEM', 'AGENT', 'OPERATOR')),
    actor_id TEXT,
    event_type TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    request_id TEXT,
    outcome TEXT NOT NULL
        CHECK (outcome IN ('SUCCESS', 'DENIED', 'FAILED')),
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_shop_id
    ON audit_logs (shop_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_resource
    ON audit_logs (resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_event_type
    ON audit_logs (event_type);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
    ON audit_logs (created_at);
