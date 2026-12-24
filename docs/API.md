# PrintFlow API Contract Specification

> **M0 Implementation Notice:**  
> Only **`GET /health`** and **`GET /api/v1`** are implemented in M0 inside `workers/api`.  
> Every other endpoint documented below is **PLANNED (M1+)** and MUST NOT be assumed live until its milestone lands.

- **Base URL (Local Dev):** `http://localhost:8787`
- **Versioned Prefix:** `/api/v1`
- **Format:** `application/json` (UTF-8)
- **Error Envelope (consistent across all routes):**
  ```json
  {
    "error": {
      "code": "STRING_ERROR_CODE",
      "message": "Human-readable message",
      "requestId": "req_01J...",
      "timestamp": "2026-12-24T17:51:58.000Z"
    }
  }
  ```

---

## 1. Implemented in M0

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Returns service name, version, status, environment, timestamp, and binding readiness (`DB`, `DOCUMENTS_BUCKET`, `PRINT_JOBS_QUEUE`). |
| `GET` | `/api/v1` | Public | Returns API version, status, and planned route group metadata. |

---

## 2. Planned Student Endpoints (M1–M4)

### 2.1 `GET /api/v1/shops/{shop_id}`
- **Status:** Planned
- **Auth:** Public (rate limited)
- **Purpose:** Fetch shop display info, operating status, supported paper sizes/color/duplex options, and active pricing summary when a student scans a shop QR code.
- **200 Response:** `{ shop_id, code, name, status, currency, capabilities, pricing_summary }`
- **Errors:** `404 SHOP_NOT_FOUND`, `403 SHOP_UNAVAILABLE`

### 2.2 `POST /api/v1/documents`
- **Status:** Planned
- **Auth:** Public session token + rate limit
- **Purpose:** Create a document metadata record and return a short-lived private upload target (R2 presigned PUT or proxied upload token).
- **Request:** `{ shop_id, original_filename, mime_type, size_bytes, client_sha256? }`
- **Validation:** Enforce allow-listed extensions/MIME types and max upload size limit before issuing upload URL.
- **201 Response:** `{ document_id, upload_url, upload_method, required_headers, expires_at }`
- **Errors:** `400 UNSUPPORTED_FILE_TYPE`, `413 FILE_TOO_LARGE`, `429 RATE_LIMITED`

### 2.3 `POST /api/v1/documents/{document_id}/preflight`
- **Status:** Planned
- **Auth:** Document session token
- **Purpose:** Confirm upload completed and enqueue the document for server/agent preflight (signature validation, malware scan, LibreOffice conversion if needed, authoritative page count).
- **Request:** `{ upload_etag? }`
- **202 Response:** `{ document_id, preflight_status: "PREFLIGHT_QUEUED" }`
- **Errors:** `404 DOCUMENT_NOT_FOUND`, `409 UPLOAD_INCOMPLETE`

### 2.4 `POST /api/v1/quotes`
- **Status:** Planned
- **Auth:** Document session token
- **Purpose:** Compute an authoritative price quote from `pricing_rules` and verified preflight `page_count`.
- **Request:** `{ shop_id, document_id, copies, page_range, paper_size, color_mode, duplex_mode }`
- **200 Response:** `{ quote_id, pricing_rule_id, effective_pages, copies, unit_price_paise, amount_paise, currency, expires_at }`
- **Errors:** `409 DOCUMENT_NOT_READY`, `422 INVALID_PRINT_OPTIONS`

### 2.5 `POST /api/v1/jobs`
- **Status:** Planned
- **Auth:** Document session token + `Idempotency-Key` header
- **Purpose:** Create a `print_job` in `AWAITING_PAYMENT` status using locked server-side pricing.
- **Request:** `{ shop_id, document_id, quote_id, copies, page_range, paper_size, color_mode, duplex_mode }`
- **201 Response:** `{ job_id, job_number, status: "AWAITING_PAYMENT", amount_paise, currency }`
- **Errors:** `409 QUOTE_EXPIRED`, `409 IDEMPOTENCY_CONFLICT`

### 2.6 `GET /api/v1/jobs/{job_id}/status`
- **Status:** Planned
- **Auth:** Job access token (scoped to job creator)
- **Purpose:** Retrieve current job state, payment status, print progress, and (once `READY_FOR_COLLECTION`) the compartment label + one-time collection QR payload.
- **200 Response:** `{ job_id, job_number, status, payment_status, updated_at, collection?: { compartment_code, qr_token?, expires_at } }`
- **Security:** Never expose another student's document metadata, internal printer credentials, or raw file URLs.

---

## 3. Planned Payment Endpoints (M3)

### 3.1 `POST /api/v1/payments/create`
- **Status:** Planned
- **Auth:** Job access token + `Idempotency-Key` header
- **Purpose:** Create a payment gateway order (e.g., Razorpay order) matching the exact server-computed `print_jobs.amount_paise`.
- **Request:** `{ job_id }`
- **201 Response:** `{ payment_id, provider: "RAZORPAY", provider_order_id, amount_paise, currency, public_checkout_key }`
- **Rule:** Never accepts a client-supplied price or amount.

### 3.2 `POST /api/v1/payments/webhook`
- **Status:** Planned
- **Auth:** Gateway HMAC signature header (e.g., `X-Razorpay-Signature`) verified using raw request body bytes.
- **Purpose:** **Sole authority** that marks a payment `CAPTURED` and transitions the associated `print_job` to `PAYMENT_VERIFIED_QUEUED`.
- **Behavior:** Store event in `webhook_events`; deduplicate by `event_id`; return `200` cleanly on valid duplicates; reject invalid signatures with `401` and log `REJECTED_SIGNATURE`.

### 3.3 `GET /api/v1/payments/{payment_id}`
- **Status:** Planned
- **Auth:** Job access token
- **Purpose:** Read payment status (`CREATED`, `PENDING`, `CAPTURED`, `FAILED`, `REFUND_PENDING`, `REFUNDED`). Does **not** trigger payment capture or job release.

---

## 4. Planned Windows Agent Endpoints (M2, M4, M5)

All `/api/v1/agent/*` endpoints (except initial enrollment on `/agent/register`) require **authenticated agent headers** (e.g., `X-Agent-Key-Id`, `X-Agent-Timestamp`, `X-Agent-Nonce`, `X-Agent-Signature` HMAC-SHA256 or mTLS).

### 4.1 `POST /api/v1/agent/register`
- **Status:** Planned
- **Auth:** One-time bootstrap enrollment token issued by shop admin
- **Purpose:** Enroll a station PC, bind its `station_id` to a `shop_id`, and exchange/register its signing key identity.
- **201 Response:** `{ station_id, shop_id, auth_key_id, config_version }`

### 4.2 `POST /api/v1/agent/heartbeat`
- **Status:** Planned
- **Purpose:** Report agent health, version, disk space, platform, printer count, and locker controller status.
- **200 Response:** `{ ack: true, server_time, config_version }`

### 4.3 `GET /api/v1/agent/config`
- **Status:** Planned
- **Purpose:** Pull desired station settings (poll interval, temp retention, allowed printer mappings, locker controller config version).

### 4.4 `POST /api/v1/agent/printers/sync`
- **Status:** Planned
- **Purpose:** Upsert discovered Windows printers, driver capabilities (`supports_color`, `supports_duplex`, paper sizes), and readiness status.

### 4.5 `POST /api/v1/agent/documents/claim`
- **Status:** Planned
- **Purpose:** Atomically lease the next `PREFLIGHT_QUEUED` document for this shop/station.
- **200 Response:** `{ task: { document_id, download_url, mime_type, original_filename, lease_expires_at } | null }`

### 4.6 `POST /api/v1/agent/documents/{id}/result`
- **Status:** Planned
- **Purpose:** Submit verified preflight results (`READY`, `FAILED`, `REJECTED`), detected MIME, SHA-256, `scan_status`, `page_count`, and normalized PDF R2 key.

### 4.7 `POST /api/v1/agent/jobs/claim`
- **Status:** Planned
- **Purpose:** Atomically lease the next `PAYMENT_VERIFIED_QUEUED` job matching available printer capabilities.
- **200 Response:** `{ job: { job_id, printer_system_name, download_url, copies, page_range, paper_size, color_mode, duplex_mode, lease_expires_at } | null }`

### 4.8 `POST /api/v1/agent/jobs/{id}/ack`
- **Status:** Planned
- **Purpose:** Acknowledge receipt and confirm the agent has durably recorded intent in its local SQLite ledger.

### 4.9 `POST /api/v1/agent/jobs/{id}/status`
- **Status:** Planned
- **Purpose:** Report spooler progression (`PRINTING`, `SPOOLED_DONE`, `READY_FOR_COLLECTION`), `spooler_job_id`, `local_ledger_id`, and reported pages.

### 4.10 `POST /api/v1/agent/jobs/{id}/failure`
- **Status:** Planned
- **Purpose:** Report structured print failure (`error_code`, `error_detail`, `retryable`, `spooler_state`) so the backend can transition to `PRINT_FAILED_RETRYABLE` or `PRINT_FAILED_MANUAL_REVIEW`.

---

## 5. Planned Hardware / Locker Endpoints (M6–M7)

### 5.1 `GET /api/v1/agent/lockers`
- **Status:** Planned
- **Auth:** Authenticated agent
- **Purpose:** Fetch assigned compartment metadata, current expected states, and pending authorized unlock commands for this station.

### 5.2 `POST /api/v1/agent/lockers/{id}/unlock`
- **Status:** Planned
- **Auth:** Authenticated agent (carrying student-scanned one-time QR token or PIN proof, OR signed operator override reference)
- **Purpose:** Validate authorization server-side, record a `collection_attempts` entry, and issue a single-use unlock directive with short TTL.
- **200 Response:** `{ authorized: true, collection_id, command_id, expires_at }`
- **Errors:** `403 UNAUTHORIZED_TOKEN`, `409 COMPARTMENT_MISMATCH`, `429 RATE_LIMITED`

### 5.3 `POST /api/v1/agent/lockers/{id}/status`
- **Status:** Planned
- **Auth:** Authenticated agent
- **Purpose:** Report physical door/lock state changes (`CLOSED`/`OPEN`, `LOCKED`/`UNLOCKED`/`JAMMED`), tamper events, and health heartbeats to `locker_compartments` and `hardware_events`.
