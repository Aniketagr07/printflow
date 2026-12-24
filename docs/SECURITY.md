# PrintFlow Security Architecture & Engineering Principles

**Status:** Security Baseline Specification (M0+)

---

## 1. Threat Model & Core Protections

### 1.1 Private Document Storage
- All uploaded raw files and normalized PDFs are stored in a **private R2 bucket (`DOCUMENTS_BUCKET`)** with public access disabled.
- Object keys use opaque non-enumerable UUID paths (e.g., `shops/{shop_id}/docs/{document_id}/raw`).
- Transfers use short-lived, scope-limited presigned URLs (single object, single HTTP method, TTL in minutes).

### 1.2 File Signature Validation & Allow-Listing
- Never trust client-supplied filenames or `Content-Type` headers alone.
- Validate magic bytes / file signatures during preflight (e.g., `%PDF-`, PNG/JPEG headers, OOXML ZIP container structure).
- Sanitize filenames strictly for display; never pass user filenames to shells, file paths, or print spooler arguments.

### 1.3 Upload Size Limits
- Enforce strict byte limits both at the API edge (before issuing upload URLs) and during storage verification.
- Reject oversized files (`413 FILE_TOO_LARGE`) and abnormal page counts (decompression/page-bomb protection) before conversion or printing.

### 1.4 Malware Scanning Strategy
- Every uploaded file starts with `scan_status = PENDING`.
- Files must pass malware scanning (e.g., isolated ClamAV / Windows Defender CLI scan on the preflight worker/agent) before reaching `READY` or being opened by LibreOffice or a printer driver.
- Infected or unscannable files transition to `scan_status = INFECTED` / `preflight_status = REJECTED`, are quarantined/deleted, and never enter print queues.

### 1.5 Sandboxed Document Conversion
- Document conversion (DOCX/PPTX/XLSX/images → PDF) executes inside an **isolated, low-privilege subprocess** with:
  - Dedicated temporary directory per document (deleted immediately afterward).
  - Hard CPU, memory, and wall-clock timeouts.
  - Macros and external network links disabled (e.g., LibreOffice headless safe flags).
  - No access to agent credentials, local SQLite ledger, or locker serial devices.

### 1.6 Payment Webhook Verification
- The payment gateway's server-to-server webhook (`POST /api/v1/payments/webhook`) is the **sole authority** that confirms payment and releases a paid print job.
- Verify the HMAC signature over the **exact raw request body** using constant-time comparison and the server-side webhook secret stored in Cloudflare Worker secrets (never in code or frontend bundles).
- Reject unsigned or invalidly signed requests with `401` and record them in `webhook_events`.

### 1.7 Idempotency & Replay Protection
- Client job/payment creation endpoints require an `Idempotency-Key` header.
- Inbound webhooks are deduplicated by unique `provider_event_id` in `webhook_events`.
- Agent-to-API signed requests include timestamp and nonce checks to reject replayed requests outside the clock-skew window (e.g., ±5 minutes).

### 1.8 Agent Authentication
- Each Windows station enrolls via a single-use admin bootstrap token (`POST /api/v1/agent/register`).
- Ongoing requests are authenticated with per-station credentials (`auth_key_id` + HMAC-SHA256 signature or mTLS client certificate).
- Compromised stations can be revoked immediately (`stations.status = 'REVOKED'`) without impacting other shops.

### 1.9 Hardware Authentication
- The ESP32 locker controller must **not** accept unauthenticated serial or LAN commands.
- Commands between the Windows agent and ESP32 carry authenticated framing (HMAC-SHA256 or mutually authenticated TLS/session keys) with monotonic sequence numbers / nonces to prevent replay unlocking.
- Hardware firmware rejects unlock commands whose TTL has expired.

### 1.10 QR Token Security
- Collection QR codes encode **high-entropy opaque random tokens** (e.g., 256-bit CSPRNG, base64url encoded) — never sequential job IDs or plaintext PINs.
- Only the **SHA-256 hash** (`token_hash`) is persisted in `collection_authorizations`.
- Tokens are **single-use** and expire automatically after the collection window.

### 1.11 Collection PIN Hashing
- If a numeric fallback PIN is enabled, hash it with a strong salted password KDF (**Argon2id** or **PBKDF2-SHA256** with high iterations) before storing `pin_hash`.
- Never log, return, or store plaintext PINs. Enforce strict failed-attempt lockouts per collection.

### 1.12 Rate Limiting
- Apply IP, shop, session, and credential-scoped rate limits on:
  - Document creation & upload URL issuance
  - Quote/job creation
  - Collection QR/PIN verification (strict anti-brute-force)
  - Public shop lookups and webhook endpoints

### 1.13 Access Control & Tenant Isolation
- Every database query scopes resources by `shop_id` (and `station_id` for agents).
- Student endpoints require unguessable scoped tokens; no endpoint lists another student's jobs or documents.
- Administrative and emergency-override actions require elevated authentication and explicit audit reason codes.

### 1.14 Data Deletion & Secret Hygiene
- Raw and normalized files are deleted from R2 after completion/expiry via automated lifecycle policies and explicit cleanup.
- Agent temporary files are deleted after conversion/printing.
- No secrets, API keys, production Cloudflare IDs, or payment credentials are ever committed to Git or exposed via `VITE_` frontend variables.

### 1.15 Audit Logs
- Immutable records in `webhook_events`, `print_events`, `print_attempts`, `collection_attempts`, and `hardware_events` preserve *who/what*, *when*, *where*, and *outcome* for financial, print, and physical-access forensics.

---

## 2. The 18 Non-Negotiable Engineering Principles

1. **Private-by-default document storage** — Never expose student documents in public buckets or predictable URLs.
2. **Server-side pricing authority** — Only the backend calculates prices from `pricing_rules` and verified page counts.
3. **Webhook-only payment release** — Never release a paid print job solely from frontend callbacks or redirect URLs.
4. **Zero secrets in frontend or Git** — Only public non-sensitive configuration is allowed in `apps/student-web`.
5. **Idempotency everywhere** — Job creation, payment creation, webhooks, and agent status updates must safely handle retries.
6. **Least-privilege outbound agent** — The Windows agent initiates outbound HTTPS only; never expose shop PCs or printers to the internet.
7. **Validate bytes, not labels** — Verify magic bytes, size limits, and scan status before opening any user document.
8. **Sandbox untrusted conversion** — Isolate LibreOffice/document rendering with strict timeouts and cleanup.
9. **Local crash-recovery ledger** — Record intent locally before touching the Windows Print Spooler to mitigate duplicate prints.
10. **Honest print semantics** — Never falsely claim physical printing is strictly *exactly-once*.
11. **Physical security reality** — Never treat a printer's standard output tray as a secure locked compartment.
12. **One-time hashed collection credentials** — Store only hashes of high-entropy QR tokens and fallback PINs; invalidate after use.
13. **Authenticated hardware commands** — Every lock actuation between agent and ESP32 must be authenticated and replay-protected.
14. **Safe failure modes** — Explicitly design and test power-loss, network-loss, paper-jam, and emergency unlock behaviors.
15. **Fail closed on security checks** — Invalid signatures, failed scans, expired tokens, or auth errors must deny access.
16. **Complete auditability** — Log immutable events for payments, printing, locker access, and emergency overrides.
17. **Short retention of sensitive content** — Delete student document files promptly after fulfillment or expiry.
18. **Strict milestone discipline** — Do not ship mock payment bypasses or unverified hardware actuation as production-ready code.
