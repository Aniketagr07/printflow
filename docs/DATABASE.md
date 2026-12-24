# PrintFlow Database Design

**Engine:** Cloudflare D1 (SQLite)  
**Status:** Proposed Schema Specification — **Production migrations are NOT created in M0.**  
**Migration Directory:** `workers/api/migrations/` (contains only `.gitkeep` in M0)

---

## 1. Design Conventions

- **Primary Keys:** TEXT UUIDv4 / ULID identifiers (e.g., `id TEXT PRIMARY KEY`) generated server-side so IDs are non-enumerable and safe for distributed creation.
- **Timestamps:** ISO-8601 UTC strings (`TEXT`, e.g., `2026-12-24T17:51:58Z`) or Unix epoch milliseconds (`INTEGER`) — standardize on **ISO-8601 UTC `TEXT`** for readability and auditability across SQLite/JSON APIs.
- **Currency Amounts:** Always store monetary values as **integer minor units** (e.g., paise for INR: `amount_paise INTEGER`) — never floating-point `REAL`.
- **Soft State & Audit:** Append-only event tables (`print_events`, `webhook_events`, `hardware_events`, `collection_attempts`, `print_attempts`) provide an immutable operational audit trail.
- **Foreign Keys:** Enable `PRAGMA foreign_keys = ON;` per connection/migration test.

---

## 2. Entity Relationship Diagram

```mermaid
erDiagram
    SHOPS ||--o{ STATIONS : "has"
    SHOPS ||--o{ PRICING_RULES : "defines"
    SHOPS ||--o{ DOCUMENTS : "receives"
    SHOPS ||--o{ PRINT_JOBS : "owns"
    STATIONS ||--o{ PRINTERS : "manages"
    STATIONS ||--o{ AGENT_HEARTBEATS : "reports"
    STATIONS ||--o{ LOCKER_COMPARTMENTS : "controls"
    STATIONS ||--o{ HARDWARE_EVENTS : "emits"
    DOCUMENTS ||--o{ PRINT_JOBS : "printed_as"
    PRINTERS ||--o{ PRINT_JOBS : "assigned_to"
    PRINT_JOBS ||--o{ PAYMENTS : "paid_by"
    PRINT_JOBS ||--o{ PRINT_EVENTS : "logs"
    PRINT_JOBS ||--o{ PRINT_ATTEMPTS : "attempts"
    PRINT_JOBS ||--o| COLLECTIONS : "collected_via"
    PAYMENTS ||--o{ WEBHOOK_EVENTS : "updated_by"
    LOCKER_COMPARTMENTS ||--o{ COLLECTIONS : "holds"
    COLLECTIONS ||--o{ COLLECTION_AUTHORIZATIONS : "authorized_by"
    COLLECTIONS ||--o{ COLLECTION_ATTEMPTS : "records"
    LOCKER_COMPARTMENTS ||--o{ HARDWARE_EVENTS : "generates"
```

---

## 3. Proposed Schema (All 16 Tables)

### 3.1 `shops`
Represents a physical print kiosk/shop tenant.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `code` | TEXT | UNIQUE NOT NULL (QR identifier, e.g., `DEMO-SHOP`) |
| `name` | TEXT | NOT NULL |
| `timezone` | TEXT | NOT NULL DEFAULT `'Asia/Kolkata'` |
| `currency` | TEXT | NOT NULL DEFAULT `'INR'` |
| `status` | TEXT | NOT NULL (`ACTIVE`, `SUSPENDED`, `MAINTENANCE`) |
| `created_at` | TEXT | NOT NULL |
| `updated_at` | TEXT | NOT NULL |

### 3.2 `stations`
Represents a Windows PC running the PrintFlow agent within a shop.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `shop_id` | TEXT | NOT NULL FK -> `shops(id)` |
| `station_code` | TEXT | NOT NULL (unique within shop) |
| `agent_version` | TEXT | Last reported agent version |
| `public_key_pem` | TEXT | Agent identity public key / HMAC key reference |
| `auth_key_id` | TEXT | UNIQUE NOT NULL (for key rotation) |
| `status` | TEXT | NOT NULL (`PENDING`, `ONLINE`, `OFFLINE`, `REVOKED`) |
| `last_seen_at` | TEXT | Nullable |
| `created_at` | TEXT | NOT NULL |
| `updated_at` | TEXT | NOT NULL |

### 3.3 `printers`
Physical or virtual Windows printer queues synced by a station agent.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `station_id` | TEXT | NOT NULL FK -> `stations(id)` |
| `system_name` | TEXT | NOT NULL (exact Windows printer name) |
| `display_name` | TEXT | NOT NULL |
| `driver_name` | TEXT | Nullable |
| `supports_color` | INTEGER | NOT NULL DEFAULT `0` (0/1) |
| `supports_duplex` | INTEGER | NOT NULL DEFAULT `0` (0/1) |
| `paper_sizes_json` | TEXT | NOT NULL DEFAULT `'["A4"]'` |
| `capability_status` | TEXT | NOT NULL (`READY`, `BUSY`, `PAPER_OUT`, `OFFLINE`, `ERROR`, `DISABLED`) |
| `dedicated_compartment_id` | TEXT | Nullable FK -> `locker_compartments(id)` |
| `last_synced_at` | TEXT | NOT NULL |

### 3.4 `pricing_rules`
Server-side authoritative pricing matrix per shop.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `shop_id` | TEXT | NOT NULL FK -> `shops(id)` |
| `paper_size` | TEXT | NOT NULL (`A4`, `A3`, `LETTER`, `LEGAL`) |
| `color_mode` | TEXT | NOT NULL (`BW`, `COLOR`) |
| `duplex_mode` | TEXT | NOT NULL (`SINGLE`, `DOUBLE`) |
| `unit_price_paise` | INTEGER | NOT NULL CHECK (`unit_price_paise >= 0`) |
| `min_charge_paise` | INTEGER | NOT NULL DEFAULT `0` |
| `effective_from` | TEXT | NOT NULL |
| `effective_to` | TEXT | Nullable |
| `is_active` | INTEGER | NOT NULL DEFAULT `1` |
| `created_at` | TEXT | NOT NULL |

### 3.5 `documents`
Uploaded source files and preflight metadata. Raw files reside in private R2 (`DOCUMENTS_BUCKET`).

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `shop_id` | TEXT | NOT NULL FK -> `shops(id)` |
| `original_filename` | TEXT | NOT NULL (sanitized display name only) |
| `mime_type` | TEXT | NOT NULL (server-detected MIME) |
| `size_bytes` | INTEGER | NOT NULL CHECK (`size_bytes > 0`) |
| `sha256_hash` | TEXT | Nullable (populated on upload/preflight verification) |
| `r2_raw_key` | TEXT | UNIQUE NOT NULL (private object key) |
| `r2_normalized_pdf_key` | TEXT | Nullable (private normalized PDF key) |
| `page_count` | INTEGER | Nullable CHECK (`page_count >= 0`) |
| `scan_status` | TEXT | NOT NULL (`PENDING`, `CLEAN`, `INFECTED`, `ERROR`) |
| `preflight_status` | TEXT | NOT NULL (`UPLOAD_PENDING`, `UPLOADED`, `PREFLIGHT_QUEUED`, `PREFLIGHT_RUNNING`, `READY`, `FAILED`, `REJECTED`) |
| `preflight_error` | TEXT | Nullable |
| `expires_at` | TEXT | NOT NULL (scheduled deletion timestamp) |
| `deleted_at` | TEXT | Nullable |
| `created_at` | TEXT | NOT NULL |
| `updated_at` | TEXT | NOT NULL |

### 3.6 `print_jobs`
Core order/job record representing a printable request with locked pricing.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `job_number` | TEXT | UNIQUE NOT NULL (human-readable short reference) |
| `shop_id` | TEXT | NOT NULL FK -> `shops(id)` |
| `document_id` | TEXT | NOT NULL FK -> `documents(id)` |
| `printer_id` | TEXT | Nullable FK -> `printers(id)` |
| `pricing_rule_id` | TEXT | NOT NULL FK -> `pricing_rules(id)` |
| `copies` | INTEGER | NOT NULL CHECK (`copies >= 1`) |
| `page_range` | TEXT | NOT NULL DEFAULT `'ALL'` |
| `effective_pages` | INTEGER | NOT NULL CHECK (`effective_pages >= 1`) |
| `paper_size` | TEXT | NOT NULL |
| `color_mode` | TEXT | NOT NULL (`BW`, `COLOR`) |
| `duplex_mode` | TEXT | NOT NULL (`SINGLE`, `DOUBLE`) |
| `amount_paise` | INTEGER | NOT NULL CHECK (`amount_paise >= 0`) |
| `currency` | TEXT | NOT NULL DEFAULT `'INR'` |
| `status` | TEXT | NOT NULL (see state constraints below) |
| `idempotency_key` | TEXT | UNIQUE NOT NULL |
| `lease_owner_station_id` | TEXT | Nullable FK -> `stations(id)` |
| `lease_expires_at` | TEXT | Nullable |
| `created_at` | TEXT | NOT NULL |
| `updated_at` | TEXT | NOT NULL |

### 3.7 `payments`
Payment attempts and verified settlement state for a `print_job`.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `job_id` | TEXT | NOT NULL FK -> `print_jobs(id)` |
| `provider` | TEXT | NOT NULL (`RAZORPAY`) |
| `provider_order_id` | TEXT | UNIQUE NOT NULL |
| `provider_payment_id` | TEXT | UNIQUE Nullable |
| `amount_paise` | INTEGER | NOT NULL CHECK (`amount_paise >= 0`) |
| `currency` | TEXT | NOT NULL DEFAULT `'INR'` |
| `status` | TEXT | NOT NULL (`CREATED`, `PENDING`, `AUTHORIZED`, `CAPTURED`, `FAILED`, `REFUND_PENDING`, `REFUNDED`, `DISPUTED`) |
| `idempotency_key` | TEXT | UNIQUE NOT NULL |
| `verified_at` | TEXT | Nullable (set **only** by verified webhook) |
| `failure_reason` | TEXT | Nullable |
| `created_at` | TEXT | NOT NULL |
| `updated_at` | TEXT | NOT NULL |

### 3.8 `webhook_events`
Immutable ledger of raw inbound payment webhooks for signature verification, replay protection, and idempotency.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `provider` | TEXT | NOT NULL |
| `event_id` | TEXT | UNIQUE NOT NULL (provider event identifier) |
| `event_type` | TEXT | NOT NULL (e.g., `payment.captured`) |
| `payment_id` | TEXT | Nullable FK -> `payments(id)` |
| `signature_valid` | INTEGER | NOT NULL (0/1) |
| `payload_sha256` | TEXT | NOT NULL |
| `payload_json` | TEXT | NOT NULL (sanitized raw body) |
| `processing_status` | TEXT | NOT NULL (`RECEIVED`, `PROCESSED`, `IGNORED_DUPLICATE`, `REJECTED_SIGNATURE`, `FAILED`) |
| `error_message` | TEXT | Nullable |
| `received_at` | TEXT | NOT NULL |
| `processed_at` | TEXT | Nullable |

### 3.9 `print_events`
Append-only lifecycle event log for `print_jobs`.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `job_id` | TEXT | NOT NULL FK -> `print_jobs(id)` |
| `actor_type` | TEXT | NOT NULL (`STUDENT`, `SYSTEM`, `PAYMENT_WEBHOOK`, `AGENT`, `OPERATOR`) |
| `actor_id` | TEXT | Nullable |
| `event_type` | TEXT | NOT NULL (e.g., `JOB_CREATED`, `PAYMENT_VERIFIED`, `LEASE_CLAIMED`, `SPOOLER_SUBMITTED`, `READY_FOR_COLLECTION`) |
| `metadata_json` | TEXT | Nullable |
| `created_at` | TEXT | NOT NULL |

### 3.10 `print_attempts`
Tracks every individual spooler submission attempt for reconciliation and failure analysis.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `job_id` | TEXT | NOT NULL FK -> `print_jobs(id)` |
| `station_id` | TEXT | NOT NULL FK -> `stations(id)` |
| `printer_id` | TEXT | NOT NULL FK -> `printers(id)` |
| `attempt_number` | INTEGER | NOT NULL |
| `local_ledger_id` | TEXT | NOT NULL (matches agent SQLite ledger UUID) |
| `spooler_job_id` | TEXT | Nullable |
| `status` | TEXT | NOT NULL (`INTENT_RECORDED`, `SUBMITTED`, `PRINTING`, `SPOOLED_DONE`, `FAILED`, `RECONCILING`, `UNCERTAIN`) |
| `pages_reported` | INTEGER | Nullable |
| `error_code` | TEXT | Nullable |
| `error_detail` | TEXT | Nullable |
| `started_at` | TEXT | NOT NULL |
| `ended_at` | TEXT | Nullable |

### 3.11 `locker_compartments`
Physical secured output compartments controlled by an ESP32 node.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `station_id` | TEXT | NOT NULL FK -> `stations(id)` |
| `compartment_code` | TEXT | NOT NULL (e.g., `C01`, unique within station) |
| `controller_node_id` | TEXT | NOT NULL (ESP32 identifier) |
| `lock_channel` | INTEGER | NOT NULL |
| `status` | TEXT | NOT NULL (`AVAILABLE`, `ASSIGNED`, `OCCUPIED`, `UNLOCKED`, `FAULT`, `DISABLED`) |
| `door_state` | TEXT | NOT NULL (`CLOSED`, `OPEN`, `UNKNOWN`) |
| `lock_state` | TEXT | NOT NULL (`LOCKED`, `UNLOCKED`, `JAMMED`, `UNKNOWN`) |
| `last_health_at` | TEXT | Nullable |
| `updated_at` | TEXT | NOT NULL |

### 3.12 `collections`
Links a completed `print_job` to a dedicated physical compartment and collection lifecycle.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `job_id` | TEXT | UNIQUE NOT NULL FK -> `print_jobs(id)` |
| `compartment_id` | TEXT | NOT NULL FK -> `locker_compartments(id)` |
| `status` | TEXT | NOT NULL (`PENDING_LOAD`, `READY`, `UNLOCK_AUTHORIZED`, `UNLOCKED`, `COLLECTED`, `EXPIRED`, `HOLD_STAFF`) |
| `ready_at` | TEXT | Nullable |
| `expires_at` | TEXT | Nullable |
| `collected_at` | TEXT | Nullable |
| `created_at` | TEXT | NOT NULL |
| `updated_at` | TEXT | NOT NULL |

### 3.13 `collection_authorizations`
Stores hashed one-time QR tokens and hashed fallback collection PINs (never plaintext).

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `collection_id` | TEXT | NOT NULL FK -> `collections(id)` |
| `token_hash` | TEXT | UNIQUE NOT NULL (SHA-256 hash of high-entropy opaque QR token) |
| `pin_hash` | TEXT | Nullable (Argon2id / PBKDF2-salted hash of fallback PIN) |
| `status` | TEXT | NOT NULL (`ACTIVE`, `REDEEMED`, `EXPIRED`, `REVOKED`) |
| `issued_at` | TEXT | NOT NULL |
| `expires_at` | TEXT | NOT NULL |
| `redeemed_at` | TEXT | Nullable |
| `revoked_at` | TEXT | Nullable |

### 3.14 `collection_attempts`
Audit log of every QR scan, PIN entry, or emergency override attempt at a locker.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `collection_id` | TEXT | Nullable FK -> `collections(id)` |
| `compartment_id` | TEXT | NOT NULL FK -> `locker_compartments(id)` |
| `method` | TEXT | NOT NULL (`QR_TOKEN`, `COLLECTION_PIN`, `EMERGENCY_OVERRIDE`) |
| `result` | TEXT | NOT NULL (`GRANTED`, `DENIED_INVALID`, `DENIED_EXPIRED`, `DENIED_USED`, `DENIED_RATE_LIMITED`, `HARDWARE_ERROR`) |
| `source_station_id` | TEXT | NOT NULL FK -> `stations(id)` |
| `reason_code` | TEXT | Nullable |
| `attempted_at` | TEXT | NOT NULL |

### 3.15 `agent_heartbeats`
Periodic health snapshots emitted by each Windows agent.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `station_id` | TEXT | NOT NULL FK -> `stations(id)` |
| `agent_version` | TEXT | NOT NULL |
| `hostname` | TEXT | Nullable |
| `platform` | TEXT | NOT NULL |
| `uptime_seconds` | INTEGER | NOT NULL |
| `disk_free_mb` | INTEGER | Nullable |
| `printer_count` | INTEGER | NOT NULL |
| `locker_controller_status` | TEXT | NOT NULL (`ONLINE`, `OFFLINE`, `DEGRADED`, `NOT_CONFIGURED`) |
| `metrics_json` | TEXT | Nullable |
| `reported_at` | TEXT | NOT NULL |

### 3.16 `hardware_events`
Telemetry and fault events reported by ESP32 locker controllers.

| Column | Type | Constraints / Notes |
|---|---|---|
| `id` | TEXT | PK |
| `station_id` | TEXT | NOT NULL FK -> `stations(id)` |
| `compartment_id` | TEXT | Nullable FK -> `locker_compartments(id)` |
| `event_type` | TEXT | NOT NULL (`LOCK_UNLOCKED`, `LOCK_LOCKED`, `DOOR_OPENED`, `DOOR_CLOSED`, `DOOR_LEFT_OPEN`, `QR_SCANNED`, `TAMPER_ALERT`, `POWER_RESTORED`, `EMERGENCY_UNLOCK`) |
| `severity` | TEXT | NOT NULL (`INFO`, `WARN`, `CRITICAL`) |
| `payload_json` | TEXT | Nullable |
| `occurred_at` | TEXT | NOT NULL |
| `recorded_at` | TEXT | NOT NULL |

---

## 4. Recommended Indexes

- `CREATE UNIQUE INDEX idx_shops_code ON shops(code);`
- `CREATE UNIQUE INDEX idx_stations_shop_code ON stations(shop_id, station_code);`
- `CREATE INDEX idx_printers_station_status ON printers(station_id, capability_status);`
- `CREATE INDEX idx_pricing_rules_lookup ON pricing_rules(shop_id, paper_size, color_mode, duplex_mode, is_active);`
- `CREATE INDEX idx_documents_preflight ON documents(preflight_status, created_at);`
- `CREATE INDEX idx_documents_expiry ON documents(expires_at) WHERE deleted_at IS NULL;`
- `CREATE INDEX idx_print_jobs_shop_status ON print_jobs(shop_id, status, created_at);`
- `CREATE INDEX idx_print_jobs_lease ON print_jobs(status, lease_expires_at);`
- `CREATE INDEX idx_payments_job ON payments(job_id, status);`
- `CREATE UNIQUE INDEX idx_webhook_events_event_id ON webhook_events(event_id);`
- `CREATE INDEX idx_print_events_job ON print_events(job_id, created_at);`
- `CREATE UNIQUE INDEX idx_print_attempts_job_num ON print_attempts(job_id, attempt_number);`
- `CREATE INDEX idx_collections_status_exp ON collections(status, expires_at);`
- `CREATE UNIQUE INDEX idx_col_auth_token_hash ON collection_authorizations(token_hash);`
- `CREATE INDEX idx_col_attempts_collection ON collection_attempts(collection_id, attempted_at);`
- `CREATE INDEX idx_agent_heartbeats_station ON agent_heartbeats(station_id, reported_at);`
- `CREATE INDEX idx_hardware_events_station ON hardware_events(station_id, occurred_at);`

---

## 5. State Constraints (`print_jobs.status`)

Valid states enforced via application layer and SQL `CHECK` constraints (in M1 migrations):

```text
CREATED
  -> AWAITING_PAYMENT
  -> PAYMENT_VERIFIED_QUEUED   (ONLY via verified payment webhook)
  -> CLAIMED_BY_AGENT
  -> PRINTING
  -> READY_FOR_COLLECTION
  -> COLLECTED

Failure / exception states:
  -> PAYMENT_FAILED
  -> PRINT_FAILED_RETRYABLE -> PAYMENT_VERIFIED_QUEUED
  -> PRINT_FAILED_MANUAL_REVIEW
  -> UNCOLLECTED_EXPIRED
  -> REFUND_PENDING -> REFUNDED
  -> CANCELLED
```

---

## 6. Retention & Audit Requirements

| Data Category | Retention Target | Deletion / Anonymization Policy |
|---|---|---|
| Raw & normalized R2 documents | Short-lived (e.g., 24h after completion or expiry) | Automated R2 lifecycle rule + explicit delete on job completion/rejection |
| `collection_authorizations` | Active until expiry/redemption | Tokens stored only as SHA-256 hashes; expired tokens purged after audit window |
| `payments` & `webhook_events` | Financial compliance window (e.g., 7 years) | Immutable; retain redacted payload if PII appears |
| `print_events`, `print_attempts` | Operational audit (180–365 days) | Export/archive before pruning |
| `agent_heartbeats` | High-frequency telemetry (30 days) | Roll up or prune periodically |
| `hardware_events` | Security/tamper audit (180 days) | Retain `CRITICAL` tamper/emergency events longer |
