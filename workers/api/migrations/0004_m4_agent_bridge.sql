-- PrintFlow M4: Authenticated Agent Bridge & Secure Print Job Dispatch
-- Migration: 0004_m4_agent_bridge.sql
--
-- Additive migration (does NOT modify 0001, 0002, or 0003).
-- Security invariants:
--   - Plaintext station secrets are NEVER stored in D1.
--     credential_hash stores SHA-256 for audit/lookup;
--     credential_ciphertext stores AES-GCM-256 encrypted key using master secret.
--   - agent_request_nonces enforces station-scoped replay protection via UNIQUE PK.
--   - lease_token_hash and token_hash store SHA-256 digests only.
--   - print_jobs.order_id is UNIQUE so one order can never create duplicate jobs.

CREATE TABLE IF NOT EXISTS stations (
    id TEXT PRIMARY KEY,
    shop_id TEXT NOT NULL,
    name TEXT NOT NULL,
    credential_id TEXT NOT NULL UNIQUE,
    credential_hash TEXT NOT NULL UNIQUE,
    credential_ciphertext TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'REVOKED')),
    enrolled_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_stations_shop_id ON stations (shop_id);
CREATE INDEX IF NOT EXISTS idx_stations_status ON stations (status);

CREATE TABLE IF NOT EXISTS agent_request_nonces (
    station_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (station_id, nonce),
    FOREIGN KEY (station_id) REFERENCES stations (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_agent_nonces_expires_at
    ON agent_request_nonces (expires_at);

CREATE TABLE IF NOT EXISTS print_jobs (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE,
    shop_id TEXT NOT NULL,
    station_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    document_sha256 TEXT NOT NULL,
    print_settings_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN (
            'QUEUED',
            'LEASED',
            'ACKNOWLEDGED',
            'DOWNLOADING',
            'VALIDATING',
            'SUBMITTING',
            'SUBMITTED',
            'SPOOLING',
            'COMPLETED',
            'FAILED',
            'CANCELLED',
            'UNKNOWN',
            'RECONCILIATION_REQUIRED'
        )),
    priority INTEGER NOT NULL DEFAULT 100,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    lease_token_hash TEXT,
    lease_expires_at TEXT,
    spooler_job_id TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT,
    FOREIGN KEY (station_id) REFERENCES stations (id) ON DELETE RESTRICT,
    FOREIGN KEY (document_id) REFERENCES documents (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_print_jobs_dispatch
    ON print_jobs (station_id, status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_print_jobs_shop_id
    ON print_jobs (shop_id);
CREATE INDEX IF NOT EXISTS idx_print_jobs_lease_expires_at
    ON print_jobs (lease_expires_at);

CREATE TABLE IF NOT EXISTS print_job_events (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    previous_state TEXT,
    new_state TEXT NOT NULL,
    actor_type TEXT NOT NULL
        CHECK (actor_type IN ('SYSTEM', 'AGENT', 'OPERATOR')),
    actor_id TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES print_jobs (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_print_job_events_job_id
    ON print_job_events (job_id, created_at);

CREATE TABLE IF NOT EXISTS agent_download_tokens (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    station_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES print_jobs (id) ON DELETE RESTRICT,
    FOREIGN KEY (station_id) REFERENCES stations (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_agent_download_tokens_job
    ON agent_download_tokens (job_id, station_id);
