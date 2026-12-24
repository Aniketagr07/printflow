# PrintFlow — Milestone 2 (M2) Validation Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Milestone:** M2 — Database, Private R2 Upload & Preflight API  
**Toolchain:** Node.js `v24.14.0`, npm `11.16.0`, Wrangler `3.114.17` (`--local`), Zod `^4.6.7`, Hono `^4.6.0`, Vitest `2.1.9`, Python `3.11.9`

---

## 1. Implemented Features

- **M2.1 Cloudflare D1 (local):** Versioned SQL migration (`workers/api/migrations/0001_m2_core_schema.sql`) creating `shops`, `upload_sessions`, `documents`, and `audit_logs` with foreign keys, unique/check constraints, indexes, UTC timestamps, and parameterized repository (`PrintFlowRepository`). Local dev seed in `scripts/seed-local-d1.sql`.
- **M2.2 Private R2 storage:** `PrivateR2Storage` adapter wrapping `DOCUMENTS_BUCKET` with opaque server-generated object keys (`shops/{shopId}/docs/{docId}/{uuid}`), non-public access, SHA-256 hashing, and deletion.
- **M2.3 Upload & Preflight API:** Full Worker-mediated lifecycle (`POST /api/v1/upload-sessions`, `PUT /:id/upload`, `POST /:id/complete`, `GET /:id`, `POST /:id/preflight`, `DELETE /:id`) with Zod v4 validation, idempotent completion, and explicit screening-only preflight (`screeningOnly: true`, `readyToPrint: false`, `pageCount: null`).
- **M2.4 Security & Tests:** 256-bit CSPRNG bearer tokens (SHA-256 hashed at rest, constant-time compare), magic-byte signature verification (PDF, PNG, JPEG, OOXML ZIP), cross-shop `X-Shop-Id` IDOR check, fixed-window rate limiter foundation (`429 RATE_LIMITED`), sanitized display names, audit logging without raw tokens, and **TD-01 (Zod v4 security upgrade)** resolved (`0` prod vulnerabilities!).

---

## 2. Files Created & Modified

- **Created:**
  - `workers/api/migrations/0001_m2_core_schema.sql`
  - `scripts/seed-local-d1.sql`
  - `workers/api/src/security/fileSignatures.ts`
  - `workers/api/src/security/crypto.ts`
  - `workers/api/src/middleware/rateLimit.ts`
  - `workers/api/src/storage/r2.ts`
  - `workers/api/src/database/repository.ts`
  - `workers/api/src/routes/uploadSessions.ts`
  - `workers/api/tests/helpers/localBindings.ts`
  - `workers/api/tests/uploadSessions.test.ts`
  - `docs/M2_IMPLEMENTATION.md`
  - `docs/M2_VALIDATION_REPORT.md`
- **Modified:**
  - `packages/shared/package.json`, `apps/student-web/package.json`, `workers/api/package.json`, `package-lock.json` (`zod` → `^4.6.7`, `@types/node` devDep in `workers/api`)
  - `workers/api/wrangler.toml` (local D1 & R2 bindings only, placeholder UUID)
  - `workers/api/src/types.ts`, `src/routes/health.ts`, `src/routes/v1.ts`, `src/index.ts`
  - `workers/api/tests/health.test.ts`
  - `.env.example`

---

## 3. Verification Results

| Suite | Command | Result | Evidence |
|---|---|---|---|
| Production dependency audit (TD-01) | `npm audit --omit=dev` | **PASS** | `found 0 vulnerabilities` (`AUDIT_EXIT=0`) after upgrading `zod` to `^4.6.7` |
| Root TypeScript typecheck | `npm run typecheck` | **PASS** | `TYPECHECK=0` across `@printflow/student-web`, `@printflow/api`, `@printflow/shared` |
| Root production build | `npm run build` | **PASS** | `BUILD=0` (Vite 6 production build + Worker tsc + shared tsc) |
| Worker unit/integration tests | `npm test` (Vitest) | **PASS** | **12/12 passed** (`health.test.ts` 5/5 + `uploadSessions.test.ts` 7/7 running actual `0001_m2_core_schema.sql` with `PRAGMA foreign_keys = ON`) |
| Wrangler local D1 migrate & seed | `wrangler d1 migrations apply printflow-local --local` + seed | **PASS** | `0001_m2_core_schema.sql` ✅ (15 commands); `DEMO-SHOP` & `CAMPUS-01` seeded; tables verified |
| Live Wrangler local D1 + R2 E2E | `wrangler dev --local --port 8787` HTTP flow | **PASS** | `HEALTH_OK=True` (`database: bound`, `databaseHealth: ok`, `storage: bound`) → `CREATED` → `UPLOADED` (64-char SHA-256) → `COMPLETE` → `PREFLIGHT` (`READY`, `screeningOnly: true`, `readyToPrint: false`) → `DELETED` |
| Python M1 regression | `compileall` + `pytest -q` | **PASS** | `COMPILEALL=0`; **42 passed in 1.91s** |

---

## 4. Local vs. Production Verification

- **Verified locally:** Local Wrangler D1 SQLite migrations, local Wrangler R2 emulation, real SQLite FK/unique constraints via `node:sqlite`, end-to-end HTTP lifecycle, CORS, auth/IDOR, rate limits, and audit logs.
- **NOT verified (strictly prohibited in M2 / ₹0 policy):** Remote Cloudflare D1, remote Cloudflare R2, remote Workers deployment, Cloudflare WAF/Durable Object rate limiting, and cron-triggered expired upload cleanup. **No Cloudflare account credentials are required for local M2 validation.**

---

## 5. Zero-Cost Policy Cost Audit (`₹0` Budget)

Per `docs/ZERO_COST_POLICY.md`:

| Service / Tool | Local or Remote | Account Required | Payment Details Required | Can Incur Charges | Free-Tier Limits / Notes |
|---|---|---|---|---|---|
| Wrangler local D1 (`--local`) | Local | No | No | No | SQLite file under `.wrangler/state/v3/d1` |
| Wrangler local R2 (`--local`) | Local | No | No | No | Local filesystem emulation under `.wrangler/state/v3/r2` |
| `node:sqlite` + Vitest | Local | No | No | No | Built into Node.js v24 + open-source Vitest |
| Zod `^4.6.7` + Hono `^4.6.0` | Local | No | No | No | Open-source npm packages (`0` prod audit vulns) |
| Python 3.11 + M1 suite | Local | No | No | No | Local regression only |
| Remote Cloudflare Workers / D1 / R2 / Queues | **Not used** | N/A | N/A | No | Strictly prohibited without explicit approval |
| Razorpay / Payment gateway | **Not used** | N/A | N/A | No | Strictly prohibited in M2 |

**Total M2 development cost:** `₹0`.

---

## 6. Hybrid-Mode Execution Note

- `qwen_status` reported `qwen2.5-coder:7b` online. One `ask_qwen` call (`fileSignatures.ts`) timed out after 3m on CPU/RAM; per `hybrid-mode` fallback policy, M2 TypeScript modules were completed directly so the milestone could be delivered and thoroughly verified without hanging.

---

## 7. Known Limitations & Technical Debt

- **TD-01 (`zod` v4 security upgrade):** **RESOLVED** (`^4.6.7`, `0` prod vulnerabilities).
- **TD-02 (`wrangler` v4 upgrade):** Deferred (v3.114.17 local D1/R2 works reliably; 13 dev-only audit items remain in toolchain).
- **TD-03 (ESLint/Prettier):** Deferred.
- **TD-04 (PlatformIO build check):** Deferred (target M6/CI).
- **TD-05 (Playwright interactive browser test):** Deferred.
- **TD-06 (`docs/API.md` `localhost` vs `127.0.0.1`):** Minor cosmetic note.
- **M1-TD-01 (Deterministic `DEVMODE` spooler adapter):** Deferred until physical printer testing.
- **M2-Note:** Screening preflight verifies magic bytes only; full PDF parsing and page counting belong to the isolated M1 Python agent stage.

---

## 8. Final Verdict & Recommended Next Milestone

**PASS** — All M2 local D1, private R2, upload-session lifecycle, preflight screening, authorization, isolation, rate-limiting, audit logging, Zod v4 security upgrade, and M0/M1 regression tests passed cleanly with **₹0** cost and zero remote deployments.

**Recommended Next Milestone:** **M3 — Pricing Quotes, Order/Job API & Mock Payment Gateway** (100% ₹0 local mock payment provider covering success, failure, pending, duplicate webhook, and invalid signature states, keeping Razorpay strictly out of local development).
