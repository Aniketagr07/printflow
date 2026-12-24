# PrintFlow — Milestone 4 (M4) Validation Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Milestone:** M4 — Authenticated Agent Bridge & Secure Print Job Dispatch  
**Platform:** Windows 10/11, Python `3.11.9`, Node.js `v24.14.0`, Wrangler `3.114.17` (`--local`), Zod `^4.6.7`, Vitest `2.1.9`

---

## 1. Implemented Functionality

- **Station Enrollment & Lifecycle (`workers/api/src/routes/agent.ts`):** Admin-gated (`X-Internal-Adapter-Key`) endpoints to enroll stations (`POST /api/v1/admin/stations`), rotate credentials (`/rotate`), and immediately revoke access (`/revoke`). Raw secrets (`pfsec_...`) are shown **once**; D1 stores `credential_hash` (SHA-256) and `credential_ciphertext` (AES-GCM-256 via `STATION_KEY_ENCRYPTION_SECRET`).
- **Cross-Language HMAC-SHA256 Auth:** Identical canonical request signing in TypeScript (`workers/api/src/security/agentAuth.ts`) and Python (`agent/printflow-agent/src/security/hmac_auth.py`), verified byte-for-byte with shared test vectors. Includes ±5 min timestamp skew, exact raw body SHA-256 check, atomic station-scoped nonce replay protection (`agent_request_nonces`), constant-time compare, revocation check, and rate limiting.
- **Additive D1 Migration (`0004_m4_agent_bridge.sql`):** `stations`, `agent_request_nonces`, `print_jobs` (`order_id UNIQUE`), `print_job_events` (append-only), and `agent_download_tokens` (single-use, short-lived). Migrations `0001`, `0002`, and `0003` remain untouched.
- **Paid-Order → Job Creation (`POST /api/v1/admin/orders/:orderId/dispatch`):** Enforces `status === 'PAID'`, verified processed `payment.succeeded` webhook event, `VALIDATED` document processing, matching SHA-256, non-deleted document, and matching shop/station. Idempotent via `UNIQUE(order_id)`.
- **Atomic Job Leasing & State Machine:** `POST /api/v1/agent/poll`, `acknowledge` (idempotent), `heartbeat`, `progress`, `complete`, `fail`, `reconcile`, `download-token`, and `GET /api/v1/agent/jobs/:jobId/document` (single-use token + hash verification, no public R2 URLs). Expired post-submit leases transition to `UNKNOWN` (never auto-requeued!).
- **Python Agent Bridge:**
  - `src/security/hmac_auth.py` — HMAC-SHA256 canonical signer.
  - `src/security/secret_store.py` — `WindowsCredentialSecretStore` backed by `win32cred` (fails closed; never stores raw secrets in SQLite) + `InMemorySecretStore` for tests.
  - `src/cloud/agent_client.py` — `AuthenticatedAgentClient` with single-use download + SHA-256 + size verification.
  - `src/cloud/orchestrator.py` — `AgentJobOrchestrator` reusing M1 `LocalPrintingEngine`, `PdfValidator`, and `SQLiteJobLedger`, cleaning temp PDFs, and escalating duplicates/crashes to `UNKNOWN`/`RECONCILIATION_REQUIRED`.
  - `src/main.py` — Added `agent enroll`, `agent status`, `agent poll`, `agent run`, `agent jobs list|status|reconcile`.

---

## 2. Canonical HMAC-SHA256 Format (Shared TS & Python)

```text
<METHOD_UPPER>\n<PATH_ONLY>\n<UNIX_TIMESTAMP_SEC>\n<NONCE>\n<BODY_SHA256_LOWER_HEX>
```

Verified shared test vector (`POST`, `/api/v1/agent/poll?unused=1`, `1766600000`, `nonce_vector_01`, `{"hello":"printflow"}`, `pfsec_shared_test_vector_secret`):
- **Body SHA-256:** `74db9b93b3e1886b28b080b57c30b683b74e51400be78b42c979446d1d56920a`
- **Signature:** `e40444ba768dd75d232d101c8b5a3f9da1a711d0a6ca7b7ffd11cb37f4332c06`

---

## 3. Print-Job State Machine

`QUEUED → LEASED → ACKNOWLEDGED → DOWNLOADING → VALIDATING → SUBMITTING → SUBMITTED → SPOOLING → COMPLETED`  
Recovery / terminal states: `FAILED`, `CANCELLED`, `UNKNOWN`, `RECONCILIATION_REQUIRED`.  
After `SUBMITTING` begins, jobs **cannot** return to `QUEUED` without explicit reconciliation.

---

## 4. Test & Verification Results

| Suite | Command | Result | Evidence |
|---|---|---|---|
| Root TypeScript typecheck | `npm run typecheck` | **PASS** | `TYPECHECK=0` (all 3 workspaces) |
| Root production build | `npm run build` | **PASS** | `BUILD=0` (Vite 6 + Worker tsc + shared tsc) |
| Vitest suite (M0–M4) | `npm test` | **PASS** | **44/44 passed** (`health` 5, `uploadSessions` 7, `pricing` 23, `m3Workflow` 5, `m4AgentBridge` 4) |
| Wrangler local D1 `0004` | `wrangler d1 migrations apply printflow-local --local` | **PASS** | `0004_m4_agent_bridge.sql` ✅ (`14 commands`); all 18 local tables verified |
| Python compile check | `python -m compileall -q src` | **PASS** | `COMPILEALL=0` |
| Python pytest (M0–M4) | `pytest -q` | **PASS** | **51 passed in 2.30s** (`47` M0–M3 + `4` new `test_m4_agent.py`) |
| Cross-language HMAC vector | Verified in both `m4AgentBridge.test.ts` and `test_m4_agent.py` | **PASS** | Exact SHA-256 and HMAC-SHA256 match |

---

## 5. Hybrid-Mode Execution Summary

- `qwen_status` confirmed `qwen2.5-coder:7b` online.
- Used `ask_qwen` sequentially for `test_cross_language_hmac_vector()` generation; independent review caught mismatched `build_canonical_request` / `sign_request` signatures and replaced them with the locked real precomputed cross-language vector.

---

## 6. Zero-Cost Policy Cost Audit (`₹0` Budget)

| Service / Tool | Local or Remote | Account Required | Payment Details Required | Can Incur Charges | Notes |
|---|---|---|---|---|---|
| Wrangler local D1 / R2 (`--local`) | Local | No | No | No | Local SQLite & R2 emulation |
| Windows Credential Manager (`win32cred`) | Local | No | No | No | Built-in OS secret store |
| Python 3.11 + `requests`, `cryptography`, `pywin32`, `pypdf`, `pytest` | Local | No | No | No | Open-source local packages |
| Vitest + `node:sqlite` + Zod `^4.6.7` | Local | No | No | No | Open-source / built-in runtimes |
| Ollama (`qwen2.5-coder:7b`) | Local | No | No | No | Local inference |
| Remote Cloudflare / Razorpay / Paid APIs | **Not used** | N/A | N/A | No | Strictly prohibited under ₹0 policy |

**Total M4 development cost:** `₹0`.

---

## 7. Known Limitations & Deferred Work

- Physical printer output and automated Windows Service installation remain deferred (no real printer attached).
- Remote Cloudflare deployment, public internet agent connectivity, student-facing upload UI, physical locker/ESP32 control, Office conversion (`M3-TD-01`), and A3 pricing remain intentionally out of scope.
- `TD-02` (`wrangler` v4), `TD-03` (ESLint/Prettier), `TD-04` (PlatformIO), and `TD-05` (Playwright E2E) remain tracked.

---

## 8. Final Verdict & Recommended Next Milestone

**PASS** — All 44 Vitest tests, 51 Python tests, local D1 migration `0004` (18 tables), cross-language HMAC vectors, and root typecheck/build checks passed with **₹0** cost and zero remote deployments.

**Recommended Next Milestone:** **M5 — Student Web Upload, Quote, Mock Checkout & Order Status UI** (connecting the existing React/Tailwind/TanStack Query frontend to local M2–M4 APIs, still 100% local and `₹0`).
