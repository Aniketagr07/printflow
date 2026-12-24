-- PrintFlow M3 Schema Migration (Cloudflare D1 / SQLite)
-- Migration: 0002_m3_processing_pricing_orders_payments.sql
--
-- Scope (M3 ONLY — additive, does NOT modify 0001_m2_core_schema.sql):
--   document_processing, pricing_versions, quotes, orders,
--   payment_attempts, payment_events
--
-- Conventions:
--   - All monetary values are integer paise (INR minor units); NEVER float/REAL.
--   - All timestamps are ISO-8601 UTC strings (TEXT).
--   - Never store raw secrets, raw upload tokens, or real payment credentials.
--   - Payment rows are strictly marked is_simulated = 1 in M3 (mock provider).

CREATE TABLE IF NOT EXISTS document_processing (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL UNIQUE,
    shop_id TEXT NOT NULL,
    document_sha256 TEXT NOT NULL,
    status TEXT NOT NULL
        CHECK (status IN ('VALIDATED', 'REJECTED', 'PROCESSING_FAILED')),
    processor_name TEXT NOT NULL,
    page_count INTEGER CHECK (page_count IS NULL OR page_count > 0),
    page_dimensions_json TEXT NOT NULL DEFAULT '[]',
    is_encrypted INTEGER NOT NULL DEFAULT 0 CHECK (is_encrypted IN (0, 1)),
    error_code TEXT,
    error_message TEXT,
    processed_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (document_id) REFERENCES documents (id) ON DELETE RESTRICT,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_document_processing_shop_id
    ON document_processing (shop_id);
CREATE INDEX IF NOT EXISTS idx_document_processing_status
    ON document_processing (status);

CREATE TABLE IF NOT EXISTS pricing_versions (
    id TEXT PRIMARY KEY,
    shop_id TEXT NOT NULL,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    label TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    a4_bw_per_page_paise INTEGER NOT NULL CHECK (a4_bw_per_page_paise >= 0),
    a4_color_per_page_paise INTEGER NOT NULL CHECK (a4_color_per_page_paise >= 0),
    a3_bw_per_page_paise INTEGER NOT NULL CHECK (a3_bw_per_page_paise >= 0),
    a3_color_per_page_paise INTEGER NOT NULL CHECK (a3_color_per_page_paise >= 0),
    duplex_policy TEXT NOT NULL DEFAULT 'PER_IMPRESSION_DISCOUNT'
        CHECK (duplex_policy IN ('PER_IMPRESSION', 'PER_IMPRESSION_DISCOUNT', 'PER_SHEET')),
    duplex_discount_per_sheet_paise INTEGER NOT NULL DEFAULT 0
        CHECK (duplex_discount_per_sheet_paise >= 0),
    service_fee_paise INTEGER NOT NULL DEFAULT 0 CHECK (service_fee_paise >= 0),
    min_order_paise INTEGER NOT NULL DEFAULT 0 CHECK (min_order_paise >= 0),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    is_demo INTEGER NOT NULL DEFAULT 1 CHECK (is_demo IN (0, 1)),
    created_at TEXT NOT NULL,
    UNIQUE (shop_id, version_number),
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_pricing_versions_shop_active
    ON pricing_versions (shop_id, is_active);

CREATE TABLE IF NOT EXISTS quotes (
    id TEXT PRIMARY KEY,
    shop_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    document_sha256 TEXT NOT NULL,
    pricing_version_id TEXT NOT NULL,
    verified_page_count INTEGER NOT NULL CHECK (verified_page_count > 0),
    copies INTEGER NOT NULL CHECK (copies >= 1 AND copies <= 50),
    color_mode TEXT NOT NULL CHECK (color_mode IN ('bw', 'color')),
    paper_size TEXT NOT NULL CHECK (paper_size IN ('A4', 'A3')),
    orientation TEXT NOT NULL CHECK (orientation IN ('portrait', 'landscape')),
    duplex INTEGER NOT NULL CHECK (duplex IN (0, 1)),
    printed_page_sides INTEGER NOT NULL CHECK (printed_page_sides > 0),
    physical_sheets INTEGER NOT NULL CHECK (physical_sheets > 0),
    billable_impressions INTEGER NOT NULL CHECK (billable_impressions > 0),
    currency TEXT NOT NULL DEFAULT 'INR',
    total_amount_paise INTEGER NOT NULL CHECK (total_amount_paise >= 0),
    itemized_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'CREATED'
        CHECK (status IN ('CREATED', 'EXPIRED', 'CONSUMED', 'CANCELLED')),
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT,
    FOREIGN KEY (document_id) REFERENCES documents (id) ON DELETE RESTRICT,
    FOREIGN KEY (pricing_version_id) REFERENCES pricing_versions (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_quotes_shop_id ON quotes (shop_id);
CREATE INDEX IF NOT EXISTS idx_quotes_document_id ON quotes (document_id);
CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes (status);

CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    shop_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    quote_id TEXT NOT NULL UNIQUE,
    idempotency_key TEXT NOT NULL UNIQUE,
    document_sha256 TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'INR',
    total_amount_paise INTEGER NOT NULL CHECK (total_amount_paise >= 0),
    pricing_snapshot_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'CREATED'
        CHECK (status IN (
            'CREATED',
            'AWAITING_PAYMENT',
            'PAID',
            'FAILED',
            'CANCELLED',
            'REFUNDED'
        )),
    paid_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT,
    FOREIGN KEY (document_id) REFERENCES documents (id) ON DELETE RESTRICT,
    FOREIGN KEY (quote_id) REFERENCES quotes (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_orders_shop_id ON orders (shop_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);

CREATE TABLE IF NOT EXISTS payment_attempts (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    shop_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    provider_reference TEXT NOT NULL UNIQUE,
    amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
    currency TEXT NOT NULL DEFAULT 'INR',
    status TEXT NOT NULL DEFAULT 'CREATED'
        CHECK (status IN ('CREATED', 'PENDING', 'SUCCEEDED', 'FAILED')),
    is_simulated INTEGER NOT NULL DEFAULT 1 CHECK (is_simulated IN (0, 1)),
    failure_code TEXT,
    failure_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE RESTRICT,
    FOREIGN KEY (shop_id) REFERENCES shops (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_order_id ON payment_attempts (order_id);
CREATE INDEX IF NOT EXISTS idx_payment_attempts_status ON payment_attempts (status);

CREATE TABLE IF NOT EXISTS payment_events (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    provider_event_id TEXT NOT NULL UNIQUE,
    order_id TEXT,
    payment_attempt_id TEXT,
    event_type TEXT NOT NULL,
    signature_valid INTEGER NOT NULL CHECK (signature_valid IN (0, 1)),
    outcome TEXT NOT NULL
        CHECK (outcome IN ('PROCESSED', 'DUPLICATE', 'REJECTED')),
    reason TEXT,
    payload_json TEXT NOT NULL,
    received_at TEXT NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders (id) ON DELETE SET NULL,
    FOREIGN KEY (payment_attempt_id) REFERENCES payment_attempts (id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_payment_events_order_id ON payment_events (order_id);
