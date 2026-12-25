-- PrintFlow Migration 0007 — M7.2 Smart Collection & QR Locker Simulation
-- Additive migration ONLY. Does NOT modify historical migrations 0001–0006.

CREATE TABLE IF NOT EXISTS locker_compartments (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id),
  locker_bank_id TEXT NOT NULL,
  display_label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (
    status IN ('AVAILABLE', 'RESERVED', 'OCCUPIED', 'UNLOCKED', 'FAULT', 'OUT_OF_SERVICE')
  ),
  door_state TEXT NOT NULL DEFAULT 'DOOR_CLOSED' CHECK (
    door_state IN ('DOOR_CLOSED', 'DOOR_OPEN', 'SENSOR_FAULT')
  ),
  assigned_order_id TEXT UNIQUE,
  assigned_at TEXT,
  last_activity_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_locker_compartments_shop_status
  ON locker_compartments(shop_id, status);

CREATE TABLE IF NOT EXISTS collection_sessions (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  shop_id TEXT NOT NULL REFERENCES shops(id),
  print_job_id TEXT NOT NULL REFERENCES print_jobs(id),
  compartment_id TEXT NOT NULL REFERENCES locker_compartments(id),
  completion_mode TEXT NOT NULL CHECK (completion_mode IN ('SIMULATED')),
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'READY' CHECK (
    status IN (
      'READY',
      'UNLOCKED',
      'DOOR_OPEN',
      'DOOR_CLOSED',
      'COLLECTED',
      'REVOKED',
      'EXPIRED',
      'UNLOCK_UNCERTAIN'
    )
  ),
  token_consumed_at TEXT,
  unlocked_at TEXT,
  door_opened_at TEXT,
  door_closed_at TEXT,
  collected_at TEXT,
  revoked_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_collection_sessions_shop_status
  ON collection_sessions(shop_id, status);

CREATE TABLE IF NOT EXISTS locker_events (
  id TEXT PRIMARY KEY,
  compartment_id TEXT NOT NULL,
  shop_id TEXT NOT NULL,
  order_id TEXT,
  collection_session_id TEXT,
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('STUDENT', 'OPERATOR', 'SIMULATOR', 'SYSTEM')),
  actor_id TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_locker_events_compartment_time
  ON locker_events(compartment_id, created_at DESC);

-- Seed example demo locker bank only when shop_demo_local exists (idempotent).
INSERT OR IGNORE INTO locker_compartments (id, shop_id, locker_bank_id, display_label, status, door_state, last_activity_at)
SELECT 'compartment_01', 'shop_demo_local', 'locker_bank_demo_01', 'Compartment 1', 'AVAILABLE', 'DOOR_CLOSED', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM shops WHERE id = 'shop_demo_local');
INSERT OR IGNORE INTO locker_compartments (id, shop_id, locker_bank_id, display_label, status, door_state, last_activity_at)
SELECT 'compartment_02', 'shop_demo_local', 'locker_bank_demo_01', 'Compartment 2', 'AVAILABLE', 'DOOR_CLOSED', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM shops WHERE id = 'shop_demo_local');
INSERT OR IGNORE INTO locker_compartments (id, shop_id, locker_bank_id, display_label, status, door_state, last_activity_at)
SELECT 'compartment_03', 'shop_demo_local', 'locker_bank_demo_01', 'Compartment 3', 'AVAILABLE', 'DOOR_CLOSED', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM shops WHERE id = 'shop_demo_local');
INSERT OR IGNORE INTO locker_compartments (id, shop_id, locker_bank_id, display_label, status, door_state, last_activity_at)
SELECT 'compartment_04', 'shop_demo_local', 'locker_bank_demo_01', 'Compartment 4', 'AVAILABLE', 'DOOR_CLOSED', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM shops WHERE id = 'shop_demo_local');
INSERT OR IGNORE INTO locker_compartments (id, shop_id, locker_bank_id, display_label, status, door_state, last_activity_at)
SELECT 'compartment_05', 'shop_demo_local', 'locker_bank_demo_01', 'Compartment 5', 'AVAILABLE', 'DOOR_CLOSED', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM shops WHERE id = 'shop_demo_local');
INSERT OR IGNORE INTO locker_compartments (id, shop_id, locker_bank_id, display_label, status, door_state, last_activity_at)
SELECT 'compartment_06', 'shop_demo_local', 'locker_bank_demo_01', 'Compartment 6', 'AVAILABLE', 'DOOR_CLOSED', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM shops WHERE id = 'shop_demo_local');
