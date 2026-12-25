# PrintFlow — Cloudflare Staging Deployment Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Verified Cloudflare Account:** `aniket.agr2007@gmail.com` (`c64b47c4e4cd68288012ed1cfbb92e9f`)  
**Wrangler Version:** `4.20.0`  
**Live Staging URL:** **`https://printflow-staging.aniket-agr2007.workers.dev`**  
**Current Version ID:** `217a99ab-37e3-4a03-8888-aef499c4714e`  
**Production untouched:** **Yes**  
**R2 disabled:** **Yes** (`code: 10042`)

---

## 1. Resources Created & Billing Classification

| Resource Type | Name | ID | Region / Config | Billing Classification |
|---|---|---|---|---|
| **D1 Database** | `printflow-staging-db` | `620cec87-b042-4844-b603-de2c2fdbb7e1` | `APAC` | Free-tier compatible (no payment prompt) |
| **KV Namespace** | `printflow-staging-documents` | `5bda855fdb154d4aa785660c15b2950d` | Remote KV | Free-tier compatible (no payment prompt; `800 writes/day` D1 guard) |
| **Worker + Static Assets** | `printflow-staging` | `217a99ab-37e3-4a03-8888-aef499c4714e` | `workers.dev`, `21 ms` startup, `175.38 KiB` gzip | Free-tier compatible (no payment prompt) |
| **R2 Bucket** | None | None | **Disabled** (`code: 10042`) | Excluded (requires payment method) |

> **Note:** Account started completely clean (`0` existing D1 DBs, `0` KV namespaces, R2 disabled). No existing resources were modified or deleted.

---

## 2. Secrets Configured (Names Only — Never Printed/Committed)

All 4 staging-only secrets were generated with 256-bit CSPRNG (`crypto.randomBytes(32).toString('base64url')`) and uploaded directly via `wrangler secret put <NAME> --env staging`:
- `INTERNAL_PROCESSOR_SECRET` ✅
- `MOCK_PAYMENT_WEBHOOK_SECRET` ✅
- `STATION_KEY_ENCRYPTION_SECRET` ✅
- `DOCUMENT_ENCRYPTION_KEY` ✅

---

## 3. Database Migrations & Synthetic Seed

- Applied migrations **`0001` through `0008`** cleanly to remote `printflow-staging-db` (`table_count: 24`, historical SQL files unmodified).
- Seeded **synthetic demo data only** (zero real student/production data):
  - Shop: `DEMO-SHOP` (`shop_demo_local`, `ACTIVE`)
  - Official A4 pricing: `12` tiers (`INR`, integer paise, zero service fee/min order)
  - Demo locker bank: `locker_bank_demo_01` (`compartment_01`–`compartment_06`)

---

## 4. Build & Staging Configuration

- Frontend built with `VITE_API_BASE_URL=https://printflow-staging.aniket-agr2007.workers.dev`, `VITE_APP_ENV=staging`, `VITE_MAX_UPLOAD_SIZE_BYTES=5242880` (`452.67 kB` JS / `17.81 kB` CSS, `1769` modules).
- `wrangler.toml` `[env.staging]` configured with exact staging D1/KV IDs, `CORS_ALLOWED_ORIGINS="https://printflow-staging.aniket-agr2007.workers.dev"`, `MAX_UPLOAD_SIZE_BYTES="5242880"`, `PAYMENT_PROVIDER="mock"`, and `X-Robots-Tag: noindex, nofollow`.
- Local default and `[env.production]` remained untouched.

---

## 5. Live Post-Deployment Smoke Test Results

| Check | Result | Evidence |
|---|---|---|
| `GET /health` | **PASS** | `200`, `X-Robots-Tag: noindex, nofollow`, `database: bound (ok)`, `storage: kv`, `maxUploadSizeBytes: 5242880` |
| `GET /` (Static Assets) | **PASS** | `200`, `text/html`, SPA `#root` present |
| `GET /configure` (SPA fallback) | **PASS** | `200`, SPA `#root` present |
| `GET /api/v1/shops/DEMO-SHOP/pricing` | **PASS** | `200`, `SHOP=DEMO-SHOP`, `TIERS=12`, `CURRENCY=INR` |
| `GET /api/v1/admin/lockers` (no auth) | **PASS** | `401` |
| `GET /api/v1/does-not-exist` | **PASS** | `404` JSON |
| `POST /api/v1/upload-sessions` (`> 5 MiB`) | **PASS** | `413 FILE_TOO_LARGE` |
| Live encrypted KV upload → complete → preflight → delete | **PASS** | `UPLOADED` → `UPLOADED` → `PREFLIGHT_PASSED=True` → `DELETED` |
| Live CORS allowlist | **PASS** | Staging origin allowed; `https://evil.example.com` rejected (`[]`) |
| R2 disabled check | **PASS** | `code: 10042` (`Please enable R2 through the Cloudflare Dashboard.`) |

---

## 6. Cost & Remaining Verification

- **Zero payment prompts encountered** while creating D1, KV, uploading secrets, or deploying `printflow-staging`.
- **R2 remains disabled**, **production untouched**, **no custom domain purchased**.
- **Owner check:** Because Wrangler OAuth does not include a billing-read scope, please do a quick 10-second check in **Cloudflare Dashboard → Manage Account → Billing** to confirm **Workers Free ($0/mo)** is displayed.
- **Not yet tested remotely:** Full interactive browser workflow with a live Windows Python agent connected to the staging URL (requires enrolling a staging station using the shop PC).

---

## Final Verdict

**`STAGING DEPLOYED — COST OR ACCOUNT STATUS NEEDS OWNER VERIFICATION`**
