# PrintFlow — M6.1 Closure & Cloud Deployment Readiness Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Budget:** ₹0 (strictly enforced — no paid services, no remote Cloudflare deploys, no new packages installed)  
**Historical migrations 0001–0004:** Unmodified (zero new migrations required for M6.1)  

---

## 1. Executive Summary

M6.1 closes the security, reliability, concurrency, and live local integration gaps identified in the M6 Final Closure Audit:

- **Phase A (Secure student order recovery):** Implemented narrowly scoped `HttpOnly`, `SameSite=Lax`, path-scoped (`Path=/api/v1/orders/<orderId>`), conditionally `Secure` cookies (`pf_order_access`) with strict `Origin` CSRF validation on cookie-authenticated mutations, plus explicit `POST /api/v1/orders/:id/session/logout` revocation. Verified zero `localStorage`/`sessionStorage`/URL token persistence.
- **Phase B (Document processing reliability):** Added pytest coverage for two consecutive processing jobs, failed-job isolation, and same-cycle document processing + print-job polling. Added Vitest coverage for expired processing-lease reclamation and stale-worker rejection (`409 LEASE_EXPIRED` / `403`).
- **Phase C (Concurrent payment webhook safety):** Added a `Promise.all` 5-way concurrent `payment.succeeded` webhook test verifying exactly 1 processed payment event, 1 print job, and 4 idempotent replays.
- **Phase D (Live local integration):** Executed a real 14-step HTTP integration test between the live local Wrangler Worker (`127.0.0.1:8787`, local D1 + local R2) and the real Python `AuthenticatedAgentClient`, `AgentJobOrchestrator`, `LocalPdfDocumentProcessor`/`PdfValidator`, and `MockSpoolerAdapter`. All 14 steps passed (`LIVE_M61_E2E_ALL_14_STEPS=PASS`).
- **Phase E (Interactive browser verification):** Chrome/Edge are installed locally, and Playwright is **not** installed. Initial DOM rendering was verified in M5, and the updated frontend compiles cleanly with `BUNDLE_SECRET_SCAN=CLEAN`. However, a full manual interactive click-through transaction in Chrome/Edge was **not** executed in this automated session and remains **UNVERIFIED**.
- **Phase F (Cloudflare deployment readiness audit):** Audited `wrangler.toml`, bindings, CORS, cookie topology, secrets, Free-plan limits, and cost risks. No remote resources were created and nothing was deployed.

---

## 2. Changes Made & Files Modified

### Added
- [orderCookie.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/security/orderCookie.ts) — Scoped `HttpOnly` cookie formatting/parsing and strict `Origin` allowlist helpers (`ORDER_ACCESS_COOKIE_NAME`, `buildOrderCookiePath`, `shouldUseSecureCookie`, `buildSetOrderAccessCookieHeader`, `buildClearOrderAccessCookieHeader`, `extractCookieValue`, `parseAllowedOrigins`, `isAllowedOrigin`).
- [m6_1Closure.test.ts](file:///D:/computer/Projects/PrintFlow/workers/api/tests/m6_1Closure.test.ts) — Vitest suite covering Phase A (10 recovery/CSRF/expiry/revocation/logout checks), Phase B (expired processing lease reclamation & stale worker rejection), and Phase C (5-way `Promise.all` concurrent webhooks).
- [M6_1_CLOSURE_VALIDATION_REPORT.md](file:///D:/computer/Projects/PrintFlow/docs/reports/M6_1_CLOSURE_VALIDATION_REPORT.md) — This report.

### Modified
- [index.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/index.ts) — Enabled `credentials: true` on strict origin-allowlisted CORS (no wildcard origin).
- [m3.ts](file:///D:/computer/Projects/PrintFlow/workers/api/src/routes/m3.ts) —
  - `POST /api/v1/orders` (`201`) sets `Set-Cookie: pf_order_access=<token>; Path=/api/v1/orders/<orderId>; HttpOnly; SameSite=Lax; Max-Age=172800` (+ `; Secure` in `staging`/`production` or HTTPS).
  - `verifyOrderAccessToken()` accepts `Authorization: Bearer <token>` OR scoped `HttpOnly` cookie `pf_order_access` (never URL query params). Mutating cookie-authenticated requests require an allowed `Origin` header (`403 CSRF_REJECTED`).
  - Added `POST /api/v1/orders/:id/session/logout` to revoke `student_access_tokens` in D1 and clear the cookie (`Max-Age=0`).
- [client.ts](file:///D:/computer/Projects/PrintFlow/apps/student-web/src/api/client.ts) — Added `credentials: 'include'` on `fetch`.
- [orders.ts](file:///D:/computer/Projects/PrintFlow/apps/student-web/src/api/orders.ts) — Made `orderAccessToken` optional in `getOrder()` and added `logoutOrderSession()`.
- [payments.ts](file:///D:/computer/Projects/PrintFlow/apps/student-web/src/api/payments.ts) — Made `orderAccessToken` optional in `initiateMockPayment()`.
- [OrderTrackingPage.tsx](file:///D:/computer/Projects/PrintFlow/apps/student-web/src/pages/OrderTrackingPage.tsx) — Queries `GET /api/v1/orders/:orderId` whenever `orderId` is present so browser reload/reopen recovers access via the scoped `HttpOnly` cookie; renders distinct expired (`410`) and auth (`401`/`403`) states; added `"Sign out of order"` button calling `logoutOrderSession`.
- [test_m6_bridge.py](file:///D:/computer/Projects/PrintFlow/agent/printflow-agent/tests/test_m6_bridge.py) — Added 3 pytest functions:
  - `test_run_once_processes_two_consecutive_documents_independently`
  - `test_failed_document_does_not_block_subsequent_processing`
  - `test_run_once_processes_document_and_polls_print_job_in_same_cycle`

### Migrations Added
- None. Existing migrations `0001`–`0005` already support all M6.1 requirements (`student_access_tokens`, `document_processing_jobs`, `print_jobs`, `payment_events`). Historical migrations `0001`–`0004` were **not** modified.

---

## 3. Token Recovery Design & Threat Analysis (Phase A)

| Property | Design | Threat Mitigated |
|---|---|---|
| Cookie attributes | `HttpOnly; SameSite=Lax; Max-Age=172800` (+ `Secure` in staging/production or HTTPS) | XSS token theft (`HttpOnly`), cross-site POST CSRF (`SameSite=Lax`), plaintext network leakage (`Secure`) |
| Path scope | `Path=/api/v1/orders/<orderId>` | Prevents one order's cookie from being sent to other orders or unrelated API endpoints |
| Storage | Only SHA-256 hash stored in D1 (`student_access_tokens.token_hash`). No `localStorage`, no `sessionStorage`, no URL query tokens | D1 read leak, browser storage exfiltration, Referer/history leakage |
| CSRF protection | Strict `Origin` allowlist check (`isAllowedOrigin`) on mutating cookie-authenticated requests (`POST /mock-payment`, `POST /session/logout`); missing/evil `Origin` → `403 CSRF_REJECTED` | Cross-site request forgery |
| Recovery response | `GET /api/v1/orders/:id` NEVER echoes `orderAccessToken` | Credential re-disclosure |
| Explicit revocation | `POST /api/v1/orders/:id/session/logout` sets `revoked_at` in D1 + clears cookie (`Max-Age=0`) | Shared-device lingering session |
| Expiry | Returns HTTP `410` with code `TOKEN_EXPIRED` | Indefinite credential lifetime |
| Cross-shop isolation | Checks `stored.shop_id === order.shop_id` and `X-Shop-Id` header | Cross-tenant access |

> **Deployment Topology Note:** In local dev, cookies are host-scoped (`localhost` ≠ `127.0.0.1`). Both frontend and API must share the same hostname (e.g., both on `localhost`, or fronted by a Vite dev proxy / Cloudflare same-origin routing in staging/production).

---

## 4. Verification Results

### Automated Regression Suite

| Area | Command / Suite | Result | Evidence |
|---|---|---|---|
| TypeScript typecheck | `npm run typecheck` | **PASS** | `TYPECHECK=0` (`student-web`, `api`, `shared`) |
| Production build | `npm run build` | **PASS** | `BUILD=0` (Vite 6: 1766 modules, `436.95 kB` JS / `17.60 kB` CSS) |
| Worker Vitest suite | `npm test` | **PASS** | **49/49 passed** in `885ms` across 7 files (`health`, `uploadSessions`, `pricing`, `m3Workflow`, `m4AgentBridge`, `m6Integration`, `m6_1Closure`) |
| Python syntax check | `python -m compileall -q src` | **PASS** | `COMPILEALL=0` |
| Python pytest suite | `pytest -q` | **PASS** | **55/55 passed** in `1.91s` (incl. 3 new M6.1 tests in `test_m6_bridge.py`) |
| Local D1 schema | `wrangler d1 execute printflow-local --local` | **PASS** | `19` app tables intact (`0001`–`0005`) |
| Frontend bundle secret scan | PowerShell regex scan on `dist/assets/*.js` | **PASS** | `BUNDLE_SECRET_SCAN=CLEAN` (zero matches for secrets, `pfstn_`, `localStorage`, `sessionStorage`) |

### Phase D — Live Local Worker ↔ Python Agent Integration

Executed `live_m61_e2e.py` using the real `AuthenticatedAgentClient`, `AgentJobOrchestrator`, `LocalPdfDocumentProcessor` (`pypdf`), `SQLiteJobLedger`, and `MockSpoolerAdapter` over real HTTP against live `wrangler dev --local --ip 127.0.0.1 --port 8787`:

```text
STEP 0 HEALTH: ok D1: None
STEP 1 STATION ENROLLED: stn_2a471e914f8842b280bbf90edd18a2fd
STEP 2 UPLOAD SESSION: upl_8d64a6e4d97b4582a23da08c6bbc562b DOC: doc_a5cb531550b7412d9082f5654f734165
STEP 3 PREFLIGHT OK
  PROCESSED QUEUED JOB: VALIDATED JOB: dproc_60efdbbeaaf74550ac869c76f236980e
STEPS 4-7 AGENT DOC PROCESSING: VALIDATED JOB: dproc_60efdbbeaaf74550ac869c76f236980e
STEP 7B VERIFIED PAGE COUNT: 3
STEP 8 QUOTE: qt_6444550ca1f046cfbb1e12cbe7f319c7 PAISE: 600
STEP 9 ORDER CREATED: ord_016c1936a33448128a37ddc3248cd31b COOKIE SET: HttpOnly + Path scoped
STEP 9B COOKIE RECOVERY OK (NO BEARER HEADER, NO RAW TOKEN ECHOED)
STEPS 10-11 PAID + AUTO-DISPATCHED JOB: pjob_46c0f4880d264072839efdc76c05323d
STEPS 12-13 AGENT PRINT JOB COMPLETED: pjob_46c0f4880d264072839efdc76c05323d
STEP 14 TRACKING VERIFIED: PAID / COMPLETED
LIVE_M61_E2E_ALL_14_STEPS=PASS
```

> **Note:** Earlier during live testing, two consecutive queued document-processing jobs (`dproc_b27bfb31...` and `dproc_0945b101...`) were also validated back-to-back over live HTTP, and station-scoped assignment correctly prevented a newer station from leasing a job assigned to an earlier active station. Test stations (`Live-Station-%`) were revoked afterward.

---

## 5. Phase E — Interactive Browser Verification

- **Tooling available:** Chrome (`C:\Program Files\Google\Chrome\Application\chrome.exe`) and Edge (`msedge.exe`). Playwright is **not** installed (no package installed per policy).
- **Verified:** Production build (`dist/`), `BUNDLE_SECRET_SCAN=CLEAN`, and prior M5 headless Chrome DOM smoke checks.
- **Unverified:** Full manual interactive click-through in a real browser window (QR URL → file picker PDF upload → processing wait → quote → order → mock payment → page refresh cookie recovery → print progress → sign out).

### Manual Checklist for Owner Sign-Off
1. Start API (`wrangler dev --local --port 8787`) and frontend (`npm run dev --workspace=@printflow/student-web`) on the **same hostname** (`localhost`).
2. Open `http://localhost:5173/?shop=DEMO-SHOP` in Chrome/Edge mobile device emulation (`390×844`).
3. Upload a valid PDF, confirm processing completes and quote matches official A4 rate card.
4. Create order, verify `pf_order_access` cookie is `HttpOnly` and scoped to `/api/v1/orders/<orderId>` in DevTools.
5. Refresh the page and close/reopen the tab to `/order/<orderId>` — confirm order recovers with zero `localStorage`/`sessionStorage` entries.
6. Run simulated payment, confirm print status updates.
7. Click **Sign out of order**, refresh — confirm `"Authorization required"` is displayed.

---

## 6. Phase F — Cloudflare Deployment Readiness Audit (No Deploy)

| Area | Finding | Risk / Action Before Staging |
|---|---|---|
| `wrangler.toml` | Currently single local config (`printflow-api-local`) with placeholder `database_id = "00000000-..."` and `local-dev-only-*` secrets in `[vars]` | **REQUIRED before staging:** Add separate `[env.staging]` and `[env.production]` blocks with real IDs; move all 3 secrets out of `[vars]` into `wrangler secret put`. |
| Wrangler version | `3.114.17` (CLI warns v4 available) | **TECH DEBT:** Plan Wrangler v4 upgrade with compatibility testing before production. |
| D1 bindings & migrations | 5 sequential migrations (`0001`–`0005`), 19 app tables, parameterized SQL everywhere | **READY** for staging migration apply order. |
| R2 private bucket | Private object keys, Worker-mediated upload/download, zero public URLs | **READY.** Add lifecycle retention policy (e.g., 24h auto-delete) in staging to protect Free-plan 10 GB cap. |
| CORS & Cookie origin | `credentials: true` with strict `CORS_ALLOWED_ORIGINS` allowlist; `SameSite=Lax`, `Secure` enabled automatically when `ENVIRONMENT=staging\|production` or HTTPS | **IMPORTANT:** Deploy frontend and API on the **same origin** (e.g., Cloudflare Pages/Worker route `/api/*`) so `SameSite=Lax` + `HttpOnly` cookies work reliably across iOS Safari & Chrome. |
| Rate limiting | In-memory Worker rate limiter (`RATE_LIMIT_MAX_REQUESTS`) | Acceptable for low-traffic staging; note it is per-isolate. Consider Cloudflare WAF Free-tier rules for public staging. |
| Upload limits & abuse | `MAX_UPLOAD_SIZE_BYTES = 26214400` (25 MB), magic-byte screening + Python `pypdf` validation | **READY.** Keep public staging rate-limited. |
| Error handling & logging | Structured JSON request logs; no tokens, HMAC secrets, or file contents logged | **READY.** |
| Agent auth & revocation | Per-station HMAC-SHA256, nonce replay protection, AES-GCM-256 encrypted secrets, immediate revocation | **READY.** |
| Student auth & CSRF | `pford_` 256-bit CSPRNG, SHA-256 in D1, scoped `HttpOnly` cookie, strict `Origin` CSRF check, logout revocation | **READY.** |

### Zero-Cost (₹0) & Cloudflare Free-Plan Audit

| Service | Current Mode | Cost | Free-Plan Limit / Risk |
|---|---|---|---|
| Cloudflare Workers (local) | `wrangler dev --local` | ₹0 | Staging Free plan: 100k req/day, 10 ms CPU/req. Do not enable Workers Paid. |
| Cloudflare D1 (local) | Local SQLite emulator | ₹0 | Free plan: 5 GB storage, 5M rows read/day, 100k writes/day. |
| Cloudflare R2 (local) | Local emulator | ₹0 | Free plan: 10 GB storage, 1M Class A / 10M Class B ops/month. **Watch:** R2 requires adding a payment method on some Cloudflare accounts even for the free tier — **do not enable remote R2 without owner approval**. |
| Python Agent + SQLite | Local Windows `.venv` | ₹0 | Zero cloud cost. |
| Mock Payment Gateway | Local HMAC-SHA256 simulator | ₹0 | Zero real money / zero Razorpay fees. |
| Dependencies | Zero new packages installed | ₹0 | N/A |

---

## 7. Requirement Classification Summary

| Phase / Requirement | Classification | Evidence |
|---|---|---|
| Phase A: HttpOnly cookie recovery, CSRF, expiry (`410`), revocation, logout, no storage/URL tokens | **VERIFIED** | `m6_1Closure.test.ts` + live HTTP `STEP 9B` |
| Phase B: 2 consecutive jobs, failed-job isolation, expired lease reclamation, stale worker rejection, print polling intact | **VERIFIED** | `test_m6_bridge.py` (55/55) + `m6_1Closure.test.ts` |
| Phase C: `Promise.all` concurrent `payment.succeeded` webhook safety & regressions | **VERIFIED** | `m6_1Closure.test.ts` (49/49) + `m3Workflow.test.ts` |
| Phase D: Live local Wrangler Worker ↔ real Python agent 14-step integration | **VERIFIED** | `LIVE_M61_E2E_ALL_14_STEPS=PASS` |
| Phase E: Manual interactive browser click-through (Chrome/Edge) | **UNVERIFIED** | Playwright not installed; checklist provided for owner sign-off |
| Phase F: Cloudflare deployment readiness & ₹0 cost audit | **VERIFIED** | Documented above; no remote resources created |

---

## 8. Final Verdict

**M6.1 PASS — READY FOR CLOUDFLARE STAGING REVIEW**

*Note: Before executing any remote staging deployment, the owner should (1) run the short manual Phase E browser checklist above, (2) confirm whether remote Cloudflare R2 requires a payment method on their account, and (3) explicitly approve staging environment creation. M7 has not been started.*
