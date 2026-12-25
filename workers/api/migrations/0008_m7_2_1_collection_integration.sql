-- PrintFlow Migration 0008 — M7.2.1 Collection Integration & Locker Command Queue
-- Additive migration ONLY. Does NOT modify historical migrations 0001–0007.
-- Establishes D1 as the SINGLE authoritative locker state with authenticated M4 agent commands.

CREATE TABLE IF NOT EXISTS locker_commands (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  locker_bank_id TEXT NOT NULL,
  compartment_id TEXT NOT NULL REFERENCES locker_compartments(id),
  order_id TEXT,
  collection_session_id TEXT,
  command_type TEXT NOT NULL CHECK (command_type IN ('UNLOCK', 'OPEN_DOOR', 'CLOSE_DOOR', 'DIAGNOSTIC')),
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'QUEUED' CHECK (
    status IN (
      'QUEUED',
      'LEASED',
      'ACKNOWLEDGED',
      'EXECUTING',
      'COMPLETED',
      'FAILED',
      'EXPIRED',
      'UNKNOWN',
      'RECONCILIATION_REQUIRED'
    )
  ),
  claimed_by_station_id TEXT,
  lease_token_hash TEXT,
  lease_expires_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  result_code TEXT,
  result_message TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_locker_commands_shop_status
  ON locker_commands(shop_id, status, created_at ASC);
