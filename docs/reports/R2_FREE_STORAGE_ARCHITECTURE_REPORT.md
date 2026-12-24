# PrintFlow — R2-Free Cloud Storage Architecture Investigation

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Mode:** READ-ONLY architecture investigation (no source code modified, no packages installed, no R2 activated, no remote deployments, ₹0 spent).

---

## 1. Executive Summary

Cloudflare R2 requires adding a payment method upfront even for its 10 GB free tier. **Cloudflare Workers Free**, **Workers KV Free**, and **D1 Free** do **not** require a credit card (they hard-throttle or return errors at quota limits rather than billing).

PrintFlow currently uses a tiny, cleanly isolated storage adapter — [r2.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/storage/r2.ts) (`PrivateR2Storage`) — referenced in only 3 runtime files:
- [uploadSessions.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/uploadSessions.ts) (`putObject`, `headObject`, `getObjectBytes`, `deleteObject`)
- [agent.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/agent.ts) (`getObjectBytes` for processing & print downloads)
- [health.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/health.ts) (`storage: bound | unbound`)

Because of this clean boundary, **PrintFlow can deploy publicly on Cloudflare Workers Free with ₹0 and no payment method**, provided we accept clear free-tier operational limits (most notably KV's **1,000 writes/day** and **1,000 deletes/day**, and **no persistent cloud storage if the shop PC is offline** under a pure relay).

---

## 2. Verified Cloudflare Free-Tier Limits (No Payment Method)

| Resource | Hard Limit (Free Plan) | Payment Method Required? | Notes for PrintFlow |
|---|---|---|---|
| Workers Free requests | **100,000 req/day** | No | Hard error on excess; no bill |
| Workers Free CPU / Memory | **10 ms CPU/req**, **128 MB RAM** | No | Buffering large 25 MiB PDFs risks isolate OOM under concurrency |
| Workers Free request body | **100 MB** | No | Comfortably above PrintFlow's 25 MiB limit |
| Workers KV storage | **1 GB total** per account/namespace | No | Sufficient for transient encrypted PDF buffer (e.g., 10–15 MiB max recommended) |
| Workers KV max value size | **25 MiB** per key | No | Matches current `MAX_UPLOAD_SIZE_BYTES = 26214400` (25 MiB) |
| Workers KV ops | **100k reads/day**, **1,000 writes/day**, **1,000 deletes/day** | No | **Primary bottleneck**: 1,000 PDF uploads/day max; use `expirationTtl` so auto-expiry avoids burning `delete()` quota |
| D1 Free | **500 MB/db**, **5 GB total**, **5M rows read/day**, **100k rows written/day** | Generally No *(verify in dashboard)* | **Hard 2 MB max row/BLOB size** — unsuitable for full PDFs |
| R2 | 10 GB/mo free | **Yes (excluded)** | Excluded by policy |

---

## 3. Evaluation of the 4 Options

### Comparison Matrix

| Criterion | Opt 1: KV as Document Storage | Opt 2: Windows Agent Relay (No Cloud Blob) | Opt 3: Other CF Free Storage (D1 BLOBs / Durable Objects) | Opt 4: Hybrid (CF API + Transient KV Buffer → Shop PC Local Storage) |
|---|---|---|---|---|
| **Max PDF size** | 25 MiB (KV limit); **recommend 10 MiB** for 128 MB Worker RAM | Limited only by Worker streaming / 100 MB body limit (no cloud disk) | D1: **2 MB/row** (chunking required, fragile); DO Free: not ideal for large PDFs | 25 MiB (KV limit); **recommend 10 MiB** for Worker RAM safety |
| **Storage capacity** | 1 GB total account | Shop PC disk (tens/hundreds of GB free) | D1: 500 MB/db (5 GB total) | 1 GB transient KV (auto-expires) + shop PC disk (durable for retention) |
| **Read / write limits** | **1,000 writes/day**, **1,000 deletes/day**, 100k reads/day | Bound only by Workers 100k req/day & shop ISP upload/download | D1: 100k rows written/day (chunking multiplies writes 5–13× per PDF!) | **1,000 writes/day** (1 KV write per upload), **0 deletes/day** if relying on `expirationTtl` |
| **Upload / download speed** | Fast global edge write; **eventual consistency** (reads can lag briefly across PoPs) | Direct pass-through; upload fails immediately if shop PC is offline | Slow (multiple D1 row writes per PDF) | Fast student upload at edge; agent pulls once within seconds and stores locally |
| **Student authentication** | Existing hashed bearer tokens + scoped `HttpOnly` cookie unchanged | Existing auth unchanged | Existing auth unchanged | Existing auth unchanged |
| **Document privacy** | Private keyspace, no public URLs, server-generated random keys | Highest cloud privacy — bytes never rest in cloud | Private in D1 | Private transient KV (auto-purged on agent ACK or TTL) + encrypted local store on shop PC |
| **Encryption** | TLS in transit; **add AES-GCM-256 envelope** before KV write (recommended) | TLS in transit; local disk encryption (DPAPI/BitLocker) | TLS in transit; encryption at rest by CF | TLS in transit + **AES-GCM-256 in KV** (decrypt only on agent or Worker with env secret) + local retention |
| **Agent offline behavior** | **Works** — student uploads succeed & wait up to TTL | **Uploads fail/block** whenever shop PC is asleep, rebooting, or ISP drops | Works (slow) | **Best** — student uploads succeed into short-TTL KV queue; agent drains automatically when back online |
| **Data durability** | Volatile / short-term (1 GB cap + eventual consistency) | Single-PC local disk | D1 backups (7d Time Travel) | Local shop PC is authoritative once ingested; KV is strictly a short-lived transfer buffer |
| **Cleanup & retention** | Native KV `expirationTtl` (automatic, zero delete-quota cost) | Local agent deletes after print + retention period | Manual SQL `DELETE` + vacuum | KV auto-expires via `expirationTtl` (e.g., 1–2 h) + early delete on ingest; local agent enforces 24 h retention |
| **Abuse prevention** | Tighter size cap (10 MiB), strict rate limit, daily upload cap (<800/day) | Same + agent queue cap | Risk of filling 500 MB D1 fast | Tighter size cap (10 MiB), per-IP rate limit, daily upload cap to protect 1,000 KV writes/day |
| **Supports M1–M6.1 pipeline?** | Yes (drop-in adapter) | Requires real-time agent relay redesign | Poor fit (chunking complexity) | **Yes — minimal changes, keeps M1–M6.1 intact** |
| **Payment method required?** | **No** | **No** | Generally No (D1) | **No** |

---

## 4. Deep Dive: Recommended Hybrid (Short-TTL KV Buffer + Windows Agent Relay)

> **Why not pure Option 2 (zero cloud buffer)?**  
> In a pure relay with zero cloud buffering, a student scanning the shop QR code while the Windows PC is momentarily offline, rebooting, or reconnecting loses the entire upload mid-flight. Adding a **short-TTL, encrypted Cloudflare KV staging buffer** (Option 4) keeps the exact same security posture while making uploads resilient to brief PC/ISP hiccups — all at **₹0 with no payment method**.

### Workflow
1. **Upload:** Student calls `POST /api/v1/upload-sessions` and `PUT /api/v1/upload-sessions/:id/upload` (existing M2 flow). Worker enforces size cap (recommend `10 MiB` on Workers Free), magic-byte screening (`verifyFileSignature`), SHA-256 hash, and writes **AES-GCM-256 encrypted bytes** to KV with `expirationTtl` (e.g., `3600` seconds / 1 hour).
   - *KV cost per PDF:* **1 write** (out of 1,000/day free).
2. **Queue metadata:** Existing `document_processing_jobs` table in D1 records `QUEUED` (unchanged M6-B schema).
3. **Agent polling & ingest:** Existing Windows Python agent calls `POST /api/v1/agent/documents/claim` (HMAC-SHA256 + nonce auth, unchanged M4/M6-B).
4. **Authenticated download:** Agent calls `GET /api/v1/agent/documents/:id/download` with `X-Lease-Token` + HMAC headers. Worker reads from KV, verifies SHA-256, streams PDF bytes back.
   - *Important KV caveat:* KV is **eventually consistent** (typically sub-second to a few seconds across PoPs). If `head`/`get` returns `null` immediately after upload, the agent treats it as a transient miss and retries on the next poll cycle (do **not** mark the document `FAILED` immediately).
5. **Local persistence & validation:** Agent stores the PDF under a restricted local directory (e.g., `data/spool/<document_id>.pdf` with restrictive Windows ACLs; never using the student filename), runs the existing M1 `PdfValidator` / M3 `LocalPdfDocumentProcessor`, and posts the authoritative result to `POST /api/v1/agent/documents/:id/result` (unchanged).
6. **Print execution:** Once the student pays (M3/M6-C webhook auto-creates `print_jobs`), the agent **reads the already-cached local PDF** (verifying SHA-256 matches the immutable quote snapshot!) instead of downloading from Cloudflare a second time. This eliminates duplicate KV reads and guarantees print execution even if the KV entry has already expired!
7. **Retention & secure cleanup:**
   - **Cloud (KV):** `expirationTtl` automatically purges staged blobs (zero KV delete quota needed; optionally delete immediately after `VALIDATED` only if daily volume is well under 1,000).
   - **Local (Windows PC):** Agent background sweep securely removes local PDFs after print completion + configured retention window (or on expiry/cancellation/deletion request).
8. **Agent offline behavior:**
   - Student uploads succeed into KV and stay queued for up to the KV TTL (e.g., 1 hour).
   - UI continues to show `Validating — waiting for shop processing agent` (already implemented in `ConfigurePrintPage.tsx`!).
   - If the agent does not claim before TTL expiry, the upload session transitions to `EXPIRED` and the UI instructs the student to retry when the shop station is online.

---

## 5. Exact Changes Required to M2–M6.1 Workflow (When Authorized Later)

No changes have been made now. When implementation is approved, the surface area is very small:

1. **Storage interface abstraction (new):**
   - Introduce `DocumentStorageAdapter` (`putObject`, `headObject`, `getObjectBytes`, `deleteObject`) implemented by both existing `PrivateR2Storage` ([r2.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/storage/r2.ts)) and a new `KvDocumentStorage` (using `env.DOCUMENTS_KV`, AES-GCM-256 envelope encryption, and `expirationTtl`).
   - Add optional `DOCUMENTS_KV?: KVNamespace` to `Bindings` in [types.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/types.ts).
2. **Upload route ([uploadSessions.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/uploadSessions.ts)):**
   - Select adapter based on bound env (`DOCUMENTS_BUCKET` if present, else `DOCUMENTS_KV`), keeping local dev 100% compatible.
   - Lower recommended default `MAX_UPLOAD_SIZE_BYTES` for Free-tier staging to `10485760` (10 MiB) to stay safely inside the 128 MB Worker isolate memory limit.
   - Account for KV eventual consistency during `complete` / `preflight` (rely on D1 metadata recorded at `PUT` time if `headObject` briefly misses on a remote edge PoP).
3. **Agent route ([agent.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/agent.ts)):**
   - Read from the storage adapter abstraction instead of directly instantiating `PrivateR2Storage`.
   - Treat transient KV `null` as retryable (`409 STAGING_PENDING` / retry) rather than fatal `404`.
   - Optionally call `deleteObject` after `VALIDATED` confirmation only when staying under KV's 1,000 deletes/day limit (otherwise rely on `expirationTtl`).
4. **Python agent ([orchestrator.py](file:///D:/computer/Projects/PrintFlow/agent/printflow-agent/src/cloud/orchestrator.py)):**
   - Keep a **local verified document cache** keyed by `document_id` (with SHA-256 check) so print jobs use the local file after validation instead of re-downloading from KV.
   - Add a retention cleanup sweep removing expired/completed/cancelled local PDFs.
5. **Health check ([health.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/health.ts)):**
   - Report `storage: 'r2' | 'kv' | 'unbound'`.
6. **Operational hardening (no code bloat):**
   - Separate rate-limit buckets for authenticated agent stations vs public student traffic (identified in [M6_1_BROWSER_ACCEPTANCE_REPORT.md](file:///D:/computer/Projects/PrintFlow/docs/reports/M6_1_BROWSER_ACCEPTANCE_REPORT.md)).
   - Daily upload guard (e.g., max `800` uploads/day) so KV's 1,000 writes/day limit is never exhausted by abuse.

---

## 6. Key Limitations & Security Trade-offs

1. **Daily volume ceiling:** KV Free limits uploads to **1,000 writes/day** (effectively ~700–850 student PDFs/day after headroom). High-volume multi-shop production will eventually need R2 or another object store.
2. **Eventual consistency:** KV writes can take a short window to propagate across Cloudflare PoPs. Mitigated by D1 being the source of truth for session metadata and agent retry on transient `null`.
3. **Isolate memory ceiling (128 MB):** Buffering a 25 MiB PDF in a Worker isolate leaves little headroom under concurrent uploads. Keeping the staging limit at **10 MiB** is strongly recommended for Workers Free.
4. **Single-PC durability:** Once staged bytes leave KV, the shop's Windows PC holds the sole copy during printing and retention. This is acceptable for ephemeral print-shop workflows (24 h retention) where students keep the original PDF on their phones.
5. **Pure relay vs hybrid:** If Cloudflare later requires a payment method for KV as well (not currently the case), pure Option 2 with Cloudflare Tunnel (`cloudflared`, free) or local-LAN relay remains the fallback — though it loses offline upload buffering.

---

## 7. Final Recommendation

**R2-FREE ARCHITECTURE FEASIBLE WITH LIMITATIONS**

Adopt **Option 4 (Hybrid: Cloudflare Workers Free + D1 Free + Short-TTL Encrypted KV Staging Buffer + Windows Agent Local Storage)** behind a `DocumentStorageAdapter` interface. It preserves the entire M0–M6.1 architecture, requires **₹0** and **no payment method**, keeps all documents private with zero public URLs, and handles brief shop-PC offline windows cleanly — subject to KV's 1,000 writes/day limit, eventual consistency, and a recommended 10 MiB staging PDF size cap.

*No source code was modified, no packages were installed, no R2 bucket was activated, and nothing was deployed.*
