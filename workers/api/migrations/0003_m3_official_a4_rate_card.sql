-- PrintFlow M3 Pricing Correction: Official A4 Tiered Rate Card
-- Migration: 0003_m3_official_a4_rate_card.sql
--
-- Additive migration (does NOT modify 0001 or 0002, preserves historical quotes).
-- Introduces per-mode, per-page-count-tier pricing in integer paise per printed
-- page-side. A3 has NO rows by default and MUST fail with UNSUPPORTED_PAPER_SIZE
-- until explicitly configured.

CREATE TABLE IF NOT EXISTS pricing_tiers (
    id TEXT PRIMARY KEY,
    pricing_version_id TEXT NOT NULL,
    paper_size TEXT NOT NULL CHECK (paper_size IN ('A4', 'A3')),
    color_mode TEXT NOT NULL CHECK (color_mode IN ('bw', 'color')),
    duplex INTEGER NOT NULL CHECK (duplex IN (0, 1)),
    min_pages INTEGER NOT NULL CHECK (min_pages >= 1),
    max_pages INTEGER CHECK (max_pages IS NULL OR max_pages >= min_pages),
    rate_per_page_side_paise INTEGER NOT NULL CHECK (rate_per_page_side_paise >= 0),
    created_at TEXT NOT NULL,
    UNIQUE (pricing_version_id, paper_size, color_mode, duplex, min_pages),
    FOREIGN KEY (pricing_version_id) REFERENCES pricing_versions (id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_pricing_tiers_lookup
    ON pricing_tiers (pricing_version_id, paper_size, color_mode, duplex, min_pages);
