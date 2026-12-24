-- PrintFlow Migration 0006 — M6.2 R2-Free Storage Daily Quota Guard
-- Additive migration ONLY. Does NOT modify historical migrations 0001–0005.
-- Provides atomic, race-free daily KV write/delete counters across all Worker isolates.

CREATE TABLE IF NOT EXISTS storage_daily_quotas (
  quota_date TEXT PRIMARY KEY,
  kv_writes INTEGER NOT NULL DEFAULT 0 CHECK (kv_writes >= 0),
  kv_deletes INTEGER NOT NULL DEFAULT 0 CHECK (kv_deletes >= 0),
  updated_at TEXT NOT NULL
);
