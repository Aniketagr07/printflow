# PrintFlow — Cloudflare Staging Preflight Report (Phase 0)

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Mode:** Strictly READ-ONLY (zero remote resources created, zero secrets written, zero deployments performed, ₹0 spent).

---

## 1. Wrangler & Account Identity

| Check | Result |
|---|---|
| Wrangler version | `4.20.0` |
| Auth method | Existing OAuth session (no tokens requested or logged) |
| Account email | `cortexbuild1@gmail.com` |
| Account name | `Cortexbuild1@gmail.com's Account` |
| Account ID | `b01348ca92e77752a4a9eed80d9d3f77` |
| Relevant OAuth scopes | `account (read)`, `workers (write)`, `workers_kv (write)`, `d1 (write)`, `workers_routes (write)`, `workers_scripts (write)` |
| Billing scope present? | **No** (Wrangler OAuth cannot inspect subscription/payment-method state) |

---

## 2. Existing Remote Resources (Read-Only Inventory)

| Resource Type | Result | Details |
|---|---|---|
| **D1 Databases** | **3 unrelated DBs exist** | `unified-ai-assistant-prod-db` (`4.47 MB`), `cortex-staging-db` (`4.35 MB`), `cortex-db` (`1.34 MB`). Total: ~`10.16 MB` across 3/10 Free-tier slots. **No PrintFlow DB exists.** None touched. |
| **KV Namespaces** | **0 exist** (`[]`) | Clean slate. **No PrintFlow KV namespace exists.** |
| **R2 Buckets** | **Disabled** (`code: 10042`) | `"Please enable R2 through the Cloudflare Dashboard."` Confirms R2 is **not** activated. |

---

## 3. Free-Tier Service Quotas (Target Limits)

| Service | Free-Tier Ceiling | PrintFlow Staging Guard |
|---|---|---|
| Workers Free | `100,000 req/day`, `10 ms CPU/req`, `128 MB RAM`, `3 MiB` gzip bundle | Bundle is `169.17 KiB` gzip; static assets served free & unlimited |
| D1 Free | `10 DBs`, `500 MB/DB`, `5 GB` total, `5M` rows read/day, `100k` writes/day | 1 new staging DB (`4/10` slots used total) |
| KV Free | `1 GB` total, `25 MiB/value`, `100k` reads/day, **`1,000` writes/day**, `1,000` deletes/day | Atomic D1 guard at **`800 writes/day`**; **`5 MiB`** max PDF; `1h` TTL (`0` deletes/day) |

---

## 4. Mandatory Stop Condition Triggered

**Preflight Result: `PAUSED — BILLING / PLAN STATUS UNVERIFIABLE VIA WRANGLER CLI`**

Per the prompt's mandatory stop conditions:
> *"1. Workers Free cannot be verified. ... If billing information cannot be verified, report that limitation and wait for the owner."*

Wrangler's OAuth session does **not** expose billing/subscription status or whether a payment method is attached to `Cortexbuild1@gmail.com's Account`. Therefore, **no remote D1 database, KV namespace, secret, or Worker deployment was created.**

### Required Owner Verification (30 seconds in Cloudflare Dashboard)
1. Open **Cloudflare Dashboard → Manage Account → Billing → Subscriptions**.
2. Confirm **Workers Free** is active (NOT Workers Paid).
3. Confirm **no paid add-ons** are active (R2 is already confirmed disabled via CLI `code: 10042`).
4. Confirm you are comfortable proceeding with creating:
   - 1 D1 database: `printflow-staging-db`
   - 1 KV namespace: `printflow-staging-documents`
   - 1 Worker with Static Assets: `printflow-staging`
5. Reply confirming **"Workers Free verified — proceed with staging deploy"**.
