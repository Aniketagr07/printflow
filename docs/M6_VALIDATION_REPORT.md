# PrintFlow — Milestone 6 (M6) Validation Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Milestone:** M6 — Security, Automatic Processing, Dispatch & Full E2E Integration  
**Toolchain:** Node.js `v24.14.0`, npm `11.16.0`, Wrangler `3.114.17` (`--local`), Zod `^4.6.7`, Hono `^4.6.0`, Vitest `2.1.9`, React `19`, Vite `6.4.6`, Python `3.11.9`

---

## 1. Implemented Changes (Additive, Reusing M0–M5)

### M6-A — Individual Student Order & Quote Security
- **Migration:** `workers/api/migrations/0005_m6_security_auto_processing.sql` adds `student_access_tokens` (`order_id UNIQUE`, `token_hash UNIQUE`, `expires_at`, `revoked_at`). Migrations `0001`–`0004` untouched.
- **Token lifecycle:** `generateOrderAccessToken()` (`pford_...`, 256-bit CSPRNG) issued **once** on `POST /api/v1/orders` (`201`) and never re-disclosed on idempotent replay. Only SHA-256 hash stored in D1; constant-time comparison via `timingSafeEqualHex()`.
- **Enforced routes:**
  - `POST /api/v1/quotes` & `GET /api/v1/quotes/:id` & `POST /api/v1/orders` require owning upload-session Bearer token.
  - `GET /api/v1/orders/:id` & `POST /api/v1/orders/:id/mock-payment` require `Authorization: Bearer <orderAccessToken>` (**ID-only access is rejected with `401 UNAUTHORIZED`**; wrong/cross-order/cross-shop/revoked → `403`, expired → `410`).
- **Frontend:** `PrintFlowContext.tsx` holds `orderAccessToken` strictly in memory (never URL or `localStorage`). `OrderTrackingPage.tsx` handles missing tokens safely.

### M6-B — Automatic Document Processing Bridge
- **Migration:** `0005_m6_security_auto_processing.sql` adds `document_processing_jobs` (`document_id UNIQUE`, `status`, lease ownership/expiry, `attempt_count`, `result_hash`).
- **Auto-enqueue:** `POST /api/v1/upload-sessions/:id/preflight` automatically enqueues an idempotent `document_processing_jobs` row (`QUEUED`) when screening passes.
- **HMAC-authenticated Worker routes (`workers/api/src/routes/agent.ts`):**
  - `POST /api/v1/agent/documents/claim` — atomic lease, reclaims expired processing leases.
  - `GET /api/v1/agent/documents/:id/download` — private R2 download gated by active processing lease + `X-Lease-Token` + SHA-256 check.
  - `POST /api/v1/agent/documents/:id/result` — verifies HMAC, active lease, SHA-256, shop/document association; rejects expired/replayed results; atomically updates `document_processing_jobs` and `document_processing`.
- **Python integration:** Extended `AuthenticatedAgentClient` (`agent_client.py`) and `AgentJobOrchestrator.process_one_document()` (`orchestrator.py`) reusing existing M3 `LocalPdfDocumentProcessor` / M1 `PdfValidator`.

### M6-C — Automatic Paid-Order Print Dispatch
- Inside verified `POST /api/v1/webhooks/mock-payment` (`eventType === 'payment.succeeded'`):
  - Looks up the shop's active station (`findFirstActiveStationForShop()`).
  - Atomically creates **exactly one** M4 `print_jobs` row (`UNIQUE(order_id)` protects against duplicates and concurrency).
  - If no active station exists, preserves `PAID` state and logs `order.dispatch_pending_no_station` (`dispatchStatus: 'PENDING_NO_STATION'`).
  - Failed, pending, and invalid-signature webhooks never dispatch.
- **Security fix caught by regression:** In `POST /api/v1/admin/orders/:orderId/dispatch`, station existence and `station.shop_id === order.shop_id` are now verified **before** returning an idempotent existing job.

### M6-D — Student Print Progress
- `GET /api/v1/orders/:id` (token-authorized) returns a safe `printJob` projection: `{ jobId, status, attemptCount, spoolerJobId, updatedAt, completedAt }` (zero station credentials, R2 keys, or lease hashes).
- `OrderTrackingPage.tsx` and `statusMap.ts` display **separate Payment Status and Print Status cards** covering all actual M4 states (`QUEUED` through `COMPLETED`, `FAILED`, `CANCELLED`, `UNKNOWN`, `RECONCILIATION_REQUIRED`). Spooler completion explicitly notes it does not prove physical collection. Polling stops only when both payment and print job reach terminal states.

---

## 2. Exact Test & Verification Results

| Suite | Command | Result | Evidence |
|---|---|---|---|
| Root TypeScript typecheck | `npm run typecheck` | **PASS** | `TYPECHECK=0` (all 3 workspaces) |
| Root production build | `npm run build` | **PASS** | `BUILD=0` (Vite 6: 1766 modules, `436.61 kB` JS / `17.60 kB` CSS) |
| Worker Vitest suite (M0–M6) | `npm test` | **PASS** | **46/46 passed in 825ms** (`health` 5, `uploadSessions` 7, `pricing` 23, `m3Workflow` 5, `m4AgentBridge` 4, `m6Integration` 2) |
| Wrangler local D1 `0005` | `wrangler d1 migrations apply printflow-local --local` | **PASS** | `0005_m6_security_auto_processing.sql` ✅ (`7 commands`); all **20** local tables verified |
| Python compile check | `python -m compileall -q src` | **PASS** | `COMPILEALL=0` |
| Python pytest (M0–M6) | `pytest -q` | **PASS** | **52/52 passed in 1.68s** (incl. new `test_m6_bridge.py`) |
| Frontend bundle secret scan | `Select-String` on `apps/student-web/dist/` | **PASS** | `BUNDLE_SECRET_SCAN=CLEAN` |

---

## 3. Zero-Cost Policy Cost Audit (`₹0` Budget)

| Service / Tool | Local or Remote | Account Required | Payment Details Required | Can Incur Charges | Notes |
|---|---|---|---|---|---|
| Wrangler local D1 / R2 (`--local`) | Local | No | No | No | Local SQLite (20 tables) & R2 emulation |
| React + Vite + Tailwind + TanStack Query + Zod | Local | No | No | No | Open-source npm packages |
| Python 3.11 + `pypdf`, `pywin32`, `requests`, `pytest` | Local | No | No | No | Open-source local packages |
| Vitest + `node:sqlite` | Local | No | No | No | Built-in / open-source test runners |
| Remote Cloudflare / Razorpay / Paid APIs | **Not used** | N/A | N/A | No | Strictly prohibited under ₹0 policy |

**Total M6 development cost:** `₹0`.

---

## 4. Known Limitations & Unresolved Risks

- **No physical printing executed** during automated tests (`MockSpoolerAdapter` only).
- **No Playwright installed**; full E2E automation was executed via Vitest + `node:sqlite` + real Python pytest (`LocalPdfDocumentProcessor` + `MockSpoolerAdapter`). Live multi-process interactive browser clicking remains a manual step.
- **No real payment gateway, remote Cloudflare deployment, Windows Service install, Office conversion (`M3-TD-01`), A3 pricing, or ESP32 locker hardware** (all intentionally out of scope).

---

## 5. Final Verdict

**M6 PASS** — Order ID-only access is closed (`401`), student-facing endpoints enforce hashed bearer tokens with constant-time compare, automatic HMAC-authenticated document processing reuses `LocalPdfDocumentProcessor`/`PdfValidator`, verified `payment.succeeded` webhooks auto-dispatch exactly one M4 print job (or safely record `PENDING_NO_STATION`), student UI displays separate payment and print status projections, all **46 Vitest + 52 Python tests** pass, bundle secret scan is clean, and total cost remains **₹0**.

*Stopped after M6 validation report as requested.*
