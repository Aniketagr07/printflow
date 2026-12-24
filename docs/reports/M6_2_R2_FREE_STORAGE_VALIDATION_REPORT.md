# PrintFlow — M6.2 R2-Free Storage Validation Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Budget:** ₹0 (no payment method, no R2 activation, no remote KV namespace created, no remote deploy, no packages installed)  
**Historical migrations 0001–0005:** Unmodified (additive migration `0006_m6_2_kv_quota.sql` applied locally)

---

## 1. Architecture & Files Changed

Replaced the hard Cloudflare R2 dependency with a pluggable `DocumentStorageAdapter` supporting:
1. **`KvDocumentStorage` (default M6.2 R2-Free):** AES-GCM-256 encrypted, short-TTL (`3600s`) Cloudflare Workers KV staging buffer via `DOCUMENTS_KV`.
2. **`PrivateR2Storage` (legacy/local compatibility):** Retained intact without requiring R2 activation.
3. **`LocalDocumentCache` (Windows agent):** Atomic, SHA-256-verified persistent local cache keyed strictly by server-generated `document_id`.

### Added Files
- [0006_m6_2_kv_quota.sql](file:///D:/computer/Projects/PrintFlow/workers/api/migrations/0006_m6_2_kv_quota.sql) — Additive D1 table `storage_daily_quotas` (`quota_date PRIMARY KEY`, `kv_writes`, `kv_deletes`, `updated_at`).
- [adapter.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/storage/adapter.ts) — `DocumentStorageAdapter`, `StoredObjectMeta`, `PutObjectOptions`, `StorageError`.
- [kv.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/storage/kv.ts) — `KvDocumentStorage` with AES-GCM-256 envelope (`PFK1`), unique 96-bit IV, key-bound AAD, fail-closed key validation, and `expirationTtl`.
- [quota.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/storage/quota.ts) — Atomic D1 daily KV write quota guard (`StorageQuotaRepository`).
- [factory.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/storage/factory.ts) — `resolveDocumentStorage(env)` (prefers `DOCUMENTS_KV`, falls back to `DOCUMENTS_BUCKET`, never falls back to plaintext).
- [local_cache.py](file:///D:/computer/Projects/PrintFlow/agent/printflow-agent/src/storage/local_cache.py) & [__init__.py](file:///D:/computer/Projects/PrintFlow/agent/printflow-agent/src/storage/__init__.py) — `LocalDocumentCache` with atomic `.tmp` + `fsync` + `os.replace`, restrictive ACLs (`icacls` / `0o700`), SHA-256 verification, and safe retention sweep.
- [m6_2KvStorage.test.ts](file:///D:/computer/Projects/PrintFlow/workers/api/tests/m6_2KvStorage.test.ts) — 6 Vitest tests covering encryption, fail-closed config, corruption/wrong-key/AAD swap, atomic quota, simultaneous uploads, eventual consistency, and SHA-256 mismatch.
- [test_m6_2_cache.py](file:///D:/computer/Projects/PrintFlow/agent/printflow-agent/tests/test_m6_2_cache.py) — 6 pytest tests covering restart persistence, disk-full (`ENOSPC`), tamper detection, cached printing without KV re-download, expired KV re-upload handling, transient retry, and active-job cleanup protection.

### Modified Files
- [r2.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/storage/r2.ts) — Implements `DocumentStorageAdapter` (`backend = 'r2'`).
- [types.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/types.ts) — Added `DOCUMENTS_KV`, `DOCUMENT_ENCRYPTION_KEY`, `KV_STAGING_TTL_SECONDS`, `DAILY_KV_WRITE_LIMIT`, `AGENT_RATE_LIMIT_MAX_REQUESTS`.
- [rateLimit.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/middleware/rateLimit.ts) — Supports per-bucket configurable limit env key.
- [uploadSessions.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/uploadSessions.ts) — Uses `resolveDocumentStorage`, 10 MiB KV default cap, atomic daily quota reservation (`429 STORAGE_QUOTA_EXHAUSTED`), KV eventual-consistency handling on `complete`/`preflight`, and safe `StorageError` responses.
- [agent.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/agent.ts) — Separate `agent_bridge` rate-limit bucket (`AGENT_RATE_LIMIT_MAX_REQUESTS`, default `240`/min); uses `resolveDocumentStorage`; returns `409 STORAGE_TRANSIENT_MISS` with `Retry-After: 5` on KV miss.
- [health.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/health.ts) — Reports `storage: 'kv' | 'r2' | 'unbound'`.
- [wrangler.toml](file:///D:/computer/Projects/PrintFlow/workers/api/wrangler.toml) — Configured local-only `[[kv_namespaces]]` binding (`00000000...`), `MAX_UPLOAD_SIZE_BYTES = "10485760"`, `KV_STAGING_TTL_SECONDS = "3600"`, `DAILY_KV_WRITE_LIMIT = "800"`, `AGENT_RATE_LIMIT_MAX_REQUESTS = "240"`, local placeholder `DOCUMENT_ENCRYPTION_KEY`, and **R2 removed/disabled**.
- [orchestrator.py](file:///D:/computer/Projects/PrintFlow/agent/printflow-agent/src/cloud/orchestrator.py) — Caches validated PDFs persistently on ingest; prints directly from verified local cache; handles `409 STORAGE_TRANSIENT_MISS` as retryable (`RETRY_TRANSIENT`); marks `TERMINAL` on completion and protects `UNKNOWN`/`RECONCILIATION_REQUIRED`.
- [localBindings.ts](file:///D:/computer/Projects/PrintFlow/workers/api/tests/helpers/localBindings.ts) — Applies migration `0006` and adds `createTestKv()`.

---

## 2. Encryption Design

- **Algorithm:** AES-GCM-256 via Web Crypto (`crypto.subtle`).
- **Key derivation:** SHA-256 digest of domain-separated `printflow-kv-doc-key-v1:<DOCUMENT_ENCRYPTION_KEY>` (minimum 16 chars required; **throws `ENCRYPTION_CONFIG_MISSING` if unset/weak — never stores plaintext**).
- **Nonce:** Fresh 96-bit (12-byte) CSPRNG IV generated per `putObject()` call.
- **Envelope format:** `[PFK1 (4 B)][IV (12 B)][AES-GCM ciphertext + 16 B auth tag]`.
- **AAD binding:** Storage `key` bound as AES-GCM Additional Authenticated Data so ciphertext cannot be swapped across keys.
- **Metadata:** Stores `{ contentType, size, sha256Hex, shopId, documentId, encrypted: true, format: 'PFK1' }` in KV metadata; decrypt verifies plaintext byte length equals `metadata.size`, and agent download verifies SHA-256 equals D1 `document_processing_jobs.document_sha256`.
- **Frontend isolation:** `BUNDLE_SECRET_SCAN=CLEAN` — zero key material or `PFK1` markers in `dist/assets/*.js`.

---

## 3. KV Eventual Consistency & Retry Behavior

- **`POST /upload-sessions/:id/complete` & `preflight`:** If `headObject()` returns `null` immediately after a confirmed `PUT` on KV, D1's authoritative `sha256_hex` + `actual_size_bytes` are honored and `storageConsistency: 'PENDING_PROPAGATION'` is returned rather than falsely rejecting the upload.
- **`GET /agent/documents/:id/download` & `GET /agent/jobs/:jobId/document`:** Returns **`409 STORAGE_TRANSIENT_MISS`** with `Retry-After: 5` when the KV object is missing.
- **Agent retry window:** `AgentJobOrchestrator.process_one_document()` returns `RETRY_TRANSIENT` without marking `PROCESSING_FAILED`, leaving the job eligible to retry after lease expiry up to the **1-hour KV TTL** (`3600s`). After TTL expiry without agent ingest, the student must re-upload.
- **Print-time cache miss:** If local cache is missing AND KV object is gone/expired, the agent reports `FAILED` with `DOCUMENT_REUPLOAD_REQUIRED` and never retries ambiguous spooler outcomes.

---

## 4. Worker CPU & Memory Benchmark (AES-GCM-256 Web Crypto)

Measured in Node.js v24 using the identical `crypto.subtle` AES-GCM-256 algorithm:

| PDF Size | Encrypt Time | Decrypt Time | ArrayBuffer Peak | Workers Free Risk (10 ms CPU / 128 MB RAM) |
|---:|---:|---:|---:|---|
| 100 KiB | `0.42 ms` | `0.21 ms` | `0.21 MiB` | Negligible |
| 1 MiB | `1.02 ms` | `1.12 ms` | `2.02 MiB` | Low |
| 5 MiB | `4.25 ms` | `5.33 ms` | `12.02 MiB` | Safe headroom |
| **10 MiB** | **`8.43 ms`** | **`8.91 ms`** | **`32.02 MiB`** | **Near 10 ms CPU ceiling** — consider `5 MiB` cap for Free-tier staging |

> **Recommendation:** For public Workers Free staging, set `MAX_UPLOAD_SIZE_BYTES = "5242880"` (5 MiB) if testing near-limit CPU spikes, or keep `10 MiB` only after verifying real Workers runtime CPU telemetry (Cloudflare executes SubtleCrypto natively in BoringSSL, which can be faster than JS wall time, though memory copies remain ~3× payload size).

---

## 5. Atomic Daily Quota & Rate Limits

- **No in-memory daily counter:** Uses D1 table `storage_daily_quotas` (`0006_m6_2_kv_quota.sql`).
- **Race-free reservation:**
  ```sql
  INSERT OR IGNORE INTO storage_daily_quotas (quota_date, kv_writes, kv_deletes, updated_at) VALUES (?, 0, 0, ?);
  UPDATE storage_daily_quotas SET kv_writes = kv_writes + 1, updated_at = ? WHERE quota_date = ? AND kv_writes < ?;
  ```
  If `changes === 0`, upload is rejected with **`429 STORAGE_QUOTA_EXHAUSTED`** and `Retry-After: 3600`.
- **Conservative limit:** `DAILY_KV_WRITE_LIMIT = "800"` (leaves 200 writes/day headroom below KV Free's 1,000/day hard limit).
- **Zero unnecessary deletes:** Normal uploads rely on `expirationTtl = 3600` (`kv_deletes = 0` observed in live test).
- **Separate rate-limit buckets:** `agent_bridge` uses `AGENT_RATE_LIMIT_MAX_REQUESTS` (`240`/min); student endpoints stay at `60`/min.

---

## 6. Local Cache Durability & Retention Cleanup

- Keyed strictly by validated `document_id` regex (`^[A-Za-z0-9_-]{2,128}$`) — never student filenames.
- Atomic writes via `.<docId>.pdf.tmp` → `flush()` → `os.fsync()` → `os.replace()`.
- Best-effort restrictive Windows ACLs (`icacls /inheritance:r /grant:r <USER>:(OI)(CI)F`) or POSIX `0o700`.
- Re-hashes SHA-256 on every `get_verified()` call before printing.
- Retention sweep (`cleanup_expired(retention_hours=24.0)`):
  - **Protected (never deleted):** `ACTIVE`, `VALIDATED`, `PRINTING`, `UNKNOWN`, `RECONCILIATION_REQUIRED`.
  - **Eligible for deletion:** Only `TERMINAL` entries whose `terminal_at` is older than 24 hours, plus orphaned `.*.tmp` files.

---

## 7. Live Local Integration Evidence (Phase I)

Ran `live_m62_kv_e2e.py` against live `wrangler dev --local` (local D1 + local KV emulator, **zero R2**) using real Python `AuthenticatedAgentClient`, `AgentJobOrchestrator`, `LocalDocumentCache`, `LocalPdfDocumentProcessor` (`pypdf`), and `MockSpoolerAdapter`:

```text
STEP 0 HEALTH: ok STORAGE: kv
STEP 1 STATION ENROLLED: stn_572d7f090dbb4417a4de95698d62f550
STEP 2-3 ENCRYPTED KV UPLOAD + COMPLETE + PREFLIGHT OK: doc_57b8e0096d104aa6bf4284d2318760f2
  PROC JOB: VALIDATED dproc_f8aef4f639d242aca1859e11f8449204
STEP 4-5 AGENT DECRYPTED KV -> VALIDATED -> CACHED LOCALLY OK
STEP 6-8 QUOTE ₹6 + ORDER + PAID + AUTO-DISPATCH OK: pjob_d309c9dd5e8d40fea682d7731ffc10a1
STEP 9-10 RESTARTED AGENT PRINTED FROM LOCAL CACHE (ZERO KV RE-READ): pjob_d309c9dd5e8d40fea682d7731ffc10a1
STEP 11 TRACKING VERIFIED: PAID / COMPLETED
LIVE_M62_KV_E2E=PASS
```

Confirmed in local D1 after test: `storage_daily_quotas` recorded `kv_writes: 1, kv_deletes: 0`. Test stations revoked afterward.

---

## 8. Regression Results

| Check | Command | Result | Evidence |
|---|---|---|---|
| TypeScript typecheck | `npm run typecheck` | **PASS** | `TYPECHECK=0` (`student-web`, `api`, `shared`) |
| Production build | `npm run build` | **PASS** | `BUILD=0` (Vite 6: 1766 modules, `436.95 kB` JS / `17.60 kB` CSS) |
| Worker Vitest suite | `npm test` | **PASS** | **55/55 passed in `925ms`** across 8 files |
| Python syntax | `python -m compileall -q src` | **PASS** | `COMPILEALL=0` |
| Python pytest suite | `pytest -q` | **PASS** | **61/61 passed in `1.71s`** |
| Local D1 migration `0006` | `wrangler d1 migrations apply printflow-local --local` | **PASS** | `0006_m6_2_kv_quota.sql ✅` |
| Frontend secret scan | PowerShell scan on `dist/assets/*.js` | **PASS** | `BUNDLE_SECRET_SCAN=CLEAN` |

---

## 9. Exact Limitations & ₹0 Cost Audit

### Limitations
1. KV Free hard cap is **1,000 writes/day** (guarded conservatively at `800`/day).
2. At **10 MiB**, AES-GCM-256 measured `8.4–8.9 ms` CPU and `32 MiB` ArrayBuffers in Node.js — close to the Workers Free `10 ms` CPU limit; consider **5 MiB** for public Free-tier staging.
3. Once a validated PDF moves into the shop PC cache and KV TTL expires, the shop PC holds the sole copy for printing/retention.
4. Wrangler `3.114.17` warns v4 is available (tracked tech debt).

### ₹0 Cost Audit
| Resource | Mode | Payment Method | Cost |
|---|---|---|---|
| Workers / KV / D1 (local emulator) | Local Wrangler | None | ₹0 |
| R2 | **Disabled / Not activated** | None | ₹0 |
| Python Agent + Local Cache + SQLite | Local Windows | None | ₹0 |
| Mock Payment Gateway | Local HMAC-SHA256 | None | ₹0 |
| New dependencies | None installed | None | ₹0 |

---

## 10. Final Verdict

**M6.2 PASS — R2-FREE STORAGE READY FOR CLOUD STAGING REVIEW**

*No remote KV namespaces were created, no R2 bucket was activated, nothing was deployed, and M7 has not been started.*
