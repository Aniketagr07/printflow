# PrintFlow — M6.3 Cloudflare Free Staging Readiness & Deployment Safety Audit

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Mode:** STRICTLY READ-ONLY (no source code modified, no packages installed, no remote resources created, no payment method added, no deployment executed, ₹0 spent).  
**Last Verified Baseline (M6.2):** `typecheck=0`, `build=0`, Vitest **55/55**, Python `compileall=0`, `pytest` **61/61**, `LIVE_M62_KV_E2E=PASS`, `BUNDLE_SECRET_SCAN=CLEAN`.

---

## 1. Executive Summary

PrintFlow's M6.2 R2-free architecture (Cloudflare Workers + D1 + AES-GCM-256 encrypted short-TTL Workers KV + persistent Windows local document cache) is **technically deployable on Cloudflare Workers Free at ₹0 with no payment method**, using **Workers Static Assets** for single-Worker, same-origin frontend + API routing.

However, **three configuration gaps and one account-level verification** remain before any remote staging deployment should proceed:
1. `wrangler.toml` currently defines **only** a local development environment with placeholder IDs (`00000000-...`) and `local-dev-only-*` secrets in `[vars]` — there is no `[env.staging]` / `[env.production]` separation and no runtime guard rejecting placeholder secrets in non-development environments.
2. Upload-size limits are **inconsistent across layers** (`25 MiB` hardcoded in frontend `LandingPage.tsx` and `agent_client.py` defaults vs `10 MiB` in `wrangler.toml` and `orchestrator.py`). Staging should standardize on **`5 MiB` (`5242880`)** for Workers Free CPU/memory headroom.
3. Cloudflare **account-level verification** is still required to confirm the owner's specific Cloudflare account allows creating a Free D1 database and Free KV namespace without a payment prompt.
4. Wrangler is `3.114.17` (CLI warns v4 available; `run_worker_first` Static Assets config works best on Wrangler v4).

---

## 2. Current Architecture & Configuration Differences

| Component | Local (Current) | Staging (Needed) | Production (Future) |
|---|---|---|---|
| Worker config | Single default env in [wrangler.toml](file:///D:/computer/Projects/PrintFlow/workers/api/wrangler.toml) (`printflow-api-local`) | Separate `[env.staging]` (`printflow-api-staging`) | Separate `[env.production]` |
| Worker bundle size | `1001.12 KiB` raw / **`167.70 KiB` gzip** (`wrangler deploy --dry-run`) | Same (well under Workers Free 3 MiB gzip limit) | Same |
| D1 binding (`DB`) | Local SQLite emulator (`database_id = 00000000-...`) | Dedicated staging D1 database ID | Separate production D1 database ID |
| KV binding (`DOCUMENTS_KV`) | Local KV emulator (`id = 00000000-...`) | Dedicated staging KV namespace ID | Separate production KV namespace ID |
| R2 binding (`DOCUMENTS_BUCKET`) | **Disabled / removed** | **Disabled** (₹0 / no-payment-method policy) | Optional future paid/approved upgrade |
| Secrets | Plaintext placeholders in `[vars]` | **`wrangler secret put --env staging`** (never in `[vars]`) | Separate prod secrets |
| Frontend hosting | Vite dev server (`localhost:5173`) | **Same-origin Workers Static Assets** (`apps/student-web/dist/`) | Same-origin Workers Static Assets |
| `ENVIRONMENT` | `"development"` | `"staging"` (`Secure` cookies enabled automatically) | `"production"` |
| Payments | Mock HMAC-SHA256 simulator | Mock HMAC-SHA256 simulator (no real money) | Future approved gateway |

---

## 3. Cloudflare Free Feasibility Matrix

| Requirement | Free-Tier Limits | Classification | Notes |
|---|---|---|---|
| Cloudflare Workers Free | 100k req/day, 10 ms CPU/req, 128 MB RAM, 3 MiB gzip bundle | **VERIFIED AVAILABLE WITHOUT PAYMENT METHOD** | Hard-throttled on excess; never billed |
| Workers Static Assets (SPA) | Free & unlimited static requests, 0 bandwidth fee, 20k files, 25 MiB/file | **VERIFIED AVAILABLE WITHOUT PAYMENT METHOD** | Eliminates separate frontend hosting & CORS |
| Workers KV Free (`DOCUMENTS_KV`) | 1 GB total, 25 MiB/value, 100k reads/day, **1,000 writes/day**, **1,000 deletes/day** | **VERIFIED AVAILABLE WITHOUT PAYMENT METHOD** | Guarded atomically at `800 writes/day` in D1; uses `expirationTtl` |
| Cloudflare D1 Free (`DB`) | 500 MB/db, 5 GB total, 5M rows read/day, 100k rows written/day, 2 MB max row/BLOB | **REQUIRES ACCOUNT VERIFICATION** | Generally free without card, but dashboard UI occasionally gates newer accounts — owner must confirm before creation |
| Cloudflare R2 | 10 GB/mo free | **REQUIRES PAYMENT METHOD** | **Excluded** by ₹0 / no-card policy |

---

## 4. Payment-Method & Billing Prerequisites

- **Do NOT add a credit/debit card** to Cloudflare.
- **Do NOT click "Activate R2" or "Upgrade to Workers Paid".**
- Before running any `wrangler d1 create` or `wrangler kv namespace create`, the owner should log in to the Cloudflare dashboard and verify that D1 & KV creation screens show **Free / $0** with no payment-method prompt. If any prompt asks for billing details, stop immediately.

---

## 5. Upload-Limit Recommendation (5 MiB Staging)

Current mismatches identified (read-only audit — no source files modified):

| Layer | File | Current Value | Recommended Staging Value |
|---|---|---|---|
| Frontend pre-check | [LandingPage.tsx](file:///D:/computer/Projects/PrintFlow/apps/student-web/src/pages/LandingPage.tsx#L30) | `25 * 1024 * 1024` (25 MiB hardcoded) | Read from API config / `5242880` (5 MiB) |
| Worker config | [wrangler.toml](file:///D:/computer/Projects/PrintFlow/workers/api/wrangler.toml#L14) | `10485760` (10 MiB) | `5242880` (**5 MiB**) in `[env.staging]` (keep `10 MiB` local option) |
| Upload route default | [uploadSessions.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/uploadSessions.ts#L32-L33) | `25 MiB` (R2) / `10 MiB` (KV) | Align KV default to `5 MiB` or explicit staging var |
| Agent download route default | [agent.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/agent.ts#L34) | `25 * 1024 * 1024` fallback | Use `MAX_UPLOAD_SIZE_BYTES` env (staging `5242880`) |
| Python HTTP client default | [agent_client.py](file:///D:/computer/Projects/PrintFlow/agent/printflow-agent/src/cloud/agent_client.py#L145) | `25 * 1024 * 1024` | Pass `max_bytes` from config (`5 MiB` staging) |
| Python orchestrator default | [orchestrator.py](file:///D:/computer/Projects/PrintFlow/agent/printflow-agent/src/cloud/orchestrator.py#L39) | `10 * 1024 * 1024` | Match staging `5 MiB` (still allows larger local override) |

**Why 5 MiB?** M6.2 measured AES-GCM-256 in Node.js v24 at **`4.25 ms` encrypt / `5.33 ms` decrypt / `12.02 MiB` ArrayBuffers** for 5 MiB vs **`8.43 ms` / `8.91 ms` / `32.02 MiB`** for 10 MiB. `5 MiB` gives comfortable headroom under Workers Free's `10 ms` CPU and `128 MB` RAM ceilings.

---

## 6. Security Audit Findings

### Storage Security
- **AES-GCM-256 (`PFK1`):** Verified sound — fresh 96-bit CSPRNG IV per write, storage key bound as AAD, fails closed (`ENCRYPTION_CONFIG_MISSING`) if key missing/weak, rejects corrupted ciphertext and wrong keys.
- **Key rotation finding (LOW/MEDIUM):** `PFK1` metadata does not yet store a `keyId`/`keyVersion`. Rotating `DOCUMENT_ENCRYPTION_KEY` will render existing in-flight KV objects undecryptable until their 1h TTL expires. Documented rotation rule: pause uploads briefly and wait 1h (or add multi-key `keyId` later).
- **KV TTL & eventual consistency:** Handled cleanly via `expirationTtl = 3600`, `PENDING_PROPAGATION` on `complete`/`preflight`, and `409 STORAGE_TRANSIENT_MISS` with `Retry-After: 5` on agent download.
- **Daily quota race safety:** Verified race-free via atomic D1 `UPDATE storage_daily_quotas SET kv_writes = kv_writes + 1 WHERE quota_date = ? AND kv_writes < ?`. *Minor note:* if `kv.put()` fails transiently *after* reserving a quota slot, that slot stays counted (safe/conservative — never allows exceeding 1,000/day, though slightly under-counts on rare KV outages).
- **Cross-shop isolation & server-generated IDs:** Enforced consistently across upload sessions, quotes, orders, agent claims, and local cache (`^[A-Za-z0-9_-]{2,128}$`).
- **Placeholder secret guard (BLOCKING before staging):** Add a fail-closed check refusing any `local-dev-only-*` secret when `ENVIRONMENT` is `staging` or `production`.
- **Rate limiter note:** In-memory per-isolate rate limiter (`60/min` student, `240/min` agent) is fine for staging but resets on isolate cold starts. Add Cloudflare WAF Free-tier rules before public campus traffic.

### Student Authentication & Browser Security
- **`pf_order_access` cookie:** Verified in real Chrome (`159.0.8154.113`) — `HttpOnly`, `SameSite=Lax`, `Path=/api/v1/orders/<orderId>`, `Max-Age=172800`, `Secure` enabled automatically when `ENVIRONMENT=staging|production` or HTTPS.
- **CSRF & CORS:** Strict origin allowlist (`credentials: true`, never `*`); mutating cookie-authenticated requests (`POST /mock-payment`, `POST /session/logout`) enforce allowed `Origin` (`403 CSRF_REJECTED`).
- **Logout & recovery:** Verified reload and cold tab-reopen recovery with `localStorage=0`, `sessionStorage=0`, plus server-side revocation (`is_revoked: 1`, HTTP `401`).
- **Same-origin requirement:** Deploying frontend + API together on one Worker eliminates cross-origin `SameSite=Lax` issues on mobile Safari and Chrome.

---

## 7. Recommended Zero-Cost Deployment Architecture

Use a **single Cloudflare Worker with Workers Static Assets** (zero separate Pages project, zero R2, ₹0):

```text
Student Phone (HTTPS, same origin: https://printflow-staging.<subdomain>.workers.dev)
   │
   ├── GET /, /configure, /order/:id   ──▶ Workers Static Assets (FREE, unlimited, SPA fallback)
   └── /api/*, /health                 ──▶ Hono Worker (run_worker_first)
                                              ├── DB: Cloudflare D1 Free (metadata, quotes, orders, quotas)
                                              └── DOCUMENTS_KV: KV Free (AES-GCM-256 encrypted, 1h TTL)
                                                       ▲
Windows Shop PC (outbound HTTPS only, HMAC-SHA256) ────┘
   ├── AuthenticatedAgentClient (claims, downloads, validates, completes)
   ├── LocalDocumentCache (atomic, SHA-256 verified, 24h post-terminal retention)
   └── LocalPrintingEngine (M1 pywin32 + SQLite ledger + crash recovery)
```

---

## 8. Required Secrets & Configuration Inventory (Values Never Printed)

| Name | Category | Scope | Purpose | Staging Source |
|---|---|---|---|---|
| `ENVIRONMENT` | Public config | Worker `[vars]` | Enables `Secure` cookies & env guard | `"staging"` |
| `API_VERSION` / `APP_NAME` | Public config | Worker `[vars]` | Health & API envelope metadata | `"v1"` / `"PrintFlow API (Staging)"` |
| `CORS_ALLOWED_ORIGINS` | Public config | Worker `[vars]` | Strict Origin/CSRF allowlist | Exact `https://...workers.dev` origin |
| `MAX_UPLOAD_SIZE_BYTES` | Public config | Worker `[vars]` | Upload & download ceiling | `"5242880"` (5 MiB) |
| `KV_STAGING_TTL_SECONDS` | Public config | Worker `[vars]` | Encrypted KV auto-purge TTL | `"3600"` (1 hour) |
| `DAILY_KV_WRITE_LIMIT` | Public config | Worker `[vars]` | Atomic D1 daily write cap | `"800"` |
| `AGENT_RATE_LIMIT_MAX_REQUESTS` | Public config | Worker `[vars]` | Agent polling limit/min | `"240"` |
| `VITE_API_BASE_URL` | Public config | Frontend build | API base URL | Same origin (`""` or staging URL) |
| `INTERNAL_PROCESSOR_SECRET` | **Worker secret** | Staging/Prod | Protects `/admin/*` & internal processor | `wrangler secret put` (CSPRNG ≥32 B) |
| `MOCK_PAYMENT_WEBHOOK_SECRET` | **Worker secret** | Staging/Prod | Signs/verifies mock payment webhook HMAC | `wrangler secret put` (CSPRNG ≥32 B) |
| `STATION_KEY_ENCRYPTION_SECRET` | **Worker secret** | Staging/Prod | AES-GCM-256 key encrypting station secrets in D1 | `wrangler secret put` (CSPRNG ≥32 B) |
| `DOCUMENT_ENCRYPTION_KEY` | **Worker secret** | Staging/Prod | AES-GCM-256 key encrypting PDFs in KV | `wrangler secret put` (CSPRNG ≥32 B) |
| Station HMAC secret | **Windows agent secret** | Per-station | Request signing (`X-Station-Signature`) | Windows Credential Manager (`win32cred`) |
| `local-dev-only-*` | **Local-only** | Dev/Test only | Never allowed outside `development`/`test` | Local `wrangler.toml` / `.dev.vars` |

---

## 9. Rollback & Disaster Recovery Plan

| Failure Scenario | Safe Procedure |
|---|---|
| Failed Worker deployment | Roll back immediately via `wrangler rollback` to the previous known-good version. |
| Incorrect env binding | Fix binding ID in `[env.staging]` and redeploy; never bind staging Worker to prod D1/KV. |
| KV unavailable or delayed | Uploads fail closed (never report success); agent treats `409 STORAGE_TRANSIENT_MISS` as retryable without marking jobs permanently failed. |
| D1 migration failure | Migrations are strictly additive (`0001`–`0006`); restore from D1 Free 7-day Time Travel if needed. Never edit historical migrations. |
| Lost `DOCUMENT_ENCRYPTION_KEY` | In-flight KV objects (≤1h TTL) become undecryptable; rotate key, clear/let TTL expire, and instruct affected students to re-upload. Already-cached validated PDFs on the shop PC are unaffected. |
| Shop PC failure | New uploads remain safely buffered in encrypted KV up to 1h TTL; once PC recovers, agent drains backlog automatically. |
| Agent restart during active job | Local SQLite ledger and `LocalDocumentCache` persist across restarts; expired processing leases are safely reclaimed (`reclaimExpiredProcessingLeases()`). |
| Active job with missing local document | Agent checks KV only if still within TTL; otherwise marks `FAILED` with `DOCUMENT_REUPLOAD_REQUIRED`. |
| `UNKNOWN` / `RECONCILIATION_REQUIRED` print job | **NEVER auto-retry physical printing.** Local cache protects the document from deletion until staff manually inspects the printer tray/queue and invokes reconciliation. |

---

## 10. Blocking Issues Before Staging Deploy

1. **No `[env.staging]` block in `wrangler.toml` and no runtime rejection of `local-dev-only-*` secrets.**
2. **Upload-limit mismatch across frontend (`25 MiB`), Worker (`10 MiB`), and Python defaults (`25 MiB`/`10 MiB`).** Align to `5 MiB` for Free-tier staging.
3. **Cloudflare account verification needed** by the owner to confirm Free D1 + Free KV creation requires zero payment method.
4. **Wrangler v3 → v4 upgrade** recommended before configuring Workers Static Assets `run_worker_first`.

---

## 11. Exact Next Steps (When Owner Approves)

1. Owner verifies in Cloudflare dashboard that Free Workers + D1 + KV creation does **not** require a payment method (do NOT touch R2).
2. Implement small pre-staging prep PR:
   - Add `[env.staging]` + Workers Static Assets routing in `wrangler.toml`.
   - Add fail-closed runtime guard rejecting `local-dev-only-*` secrets when `ENVIRONMENT !== 'development' && ENVIRONMENT !== 'test'`.
   - Align staging upload limit to `5242880` (`5 MiB`) across frontend, Worker, and Python agent.
   - Upgrade Wrangler v3 → v4 and re-run full regression suite.
3. Owner creates staging D1 & KV namespaces, applies migrations `0001`–`0006`, uploads 4 CSPRNG secrets via `wrangler secret put --env staging`, and deploys staging.
4. Enroll one shop station against staging and run one live smoke test with mock payment.

---

## 12. ₹0 Cost Confirmation

| Activity in M6.3 | Cost |
|---|---|
| Read-only code & config inspection | ₹0 |
| `wrangler deploy --dry-run` (local bundle size check only) | ₹0 |
| Public documentation lookup | ₹0 |
| Remote resources created / payment methods added / packages installed | **None (₹0)** |

---

## Final Verdict

**M6.3 CONDITIONAL — ACCOUNT OR CONFIGURATION VERIFICATION REQUIRED**

*No application source files were modified, no remote resources were created, no deployment was performed, and M7 has not been started.*
