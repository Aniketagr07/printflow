# PrintFlow — M3 Official A4 Pricing Update Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Scope:** Replace active DEMO pricing with the owner's official A4 tiered rate card (no M4 features, no remote deployment, no real payments, `₹0` cost).

---

## 1. Official A4 Rate Card Applied (Integer Paise per Printed Page-Side)

| Print mode | 1–10 pages | 11–100 pages | 101+ pages |
|---|---:|---:|---:|
| Colour simplex (`color`, `duplex=false`) | `1000` (₹10.00) | `900` (₹9.00) | `700` (₹7.00) |
| B&W simplex (`bw`, `duplex=false`) | `200` (₹2.00) | `150` (₹1.50) | `100` (₹1.00) |
| Colour duplex (`color`, `duplex=true`) | `700` (₹7.00) | `600` (₹6.00) | `350` (₹3.50) |
| B&W duplex (`bw`, `duplex=true`) | `200` (₹2.00) | `100` (₹1.00) | `80` (₹0.80) |

- **Service fee:** `0 paise` (none configured).
- **Minimum order charge:** `0 paise` (none configured).
- **Duplex discount:** `0 paise` (duplex uses its own rate table; no double-discount).
- **A3:** Intentionally unconfigured — returns `422 UNSUPPORTED_PAPER_SIZE`.
- **Tier selection:** Uses the **original document's verified PDF page count** (never multiplied by copies). Same tier rate applies to every copy.
- **Odd-page duplex:** Blank reverse sides are **NOT** billed; `physical_sheets = floor((pages + 1) / 2) * copies` is still recorded for physical supply tracking.

---

## 2. Files Created & Modified

- **Created:**
  - `workers/api/migrations/0003_m3_official_a4_rate_card.sql` (adds `pricing_tiers` table; `0001` & `0002` untouched)
  - `docs/M3_PRICING_UPDATE_REPORT.md` (this report)
- **Modified:**
  - `scripts/seed-local-d1.sql` (deactivates `prc_demo_v1` / `prc_campus01_v1` with `is_active = 0`; seeds `prc_demo_v2_official_a4` / `prc_campus01_v2_official_a4` with all 12 official A4 tiers)
  - `workers/api/src/pricing/calculator.ts` (integer-paise tiered engine + `UnsupportedPricingError`)
  - `workers/api/src/database/m3Repository.ts` (`PricingTierRow`, `getPricingTiers()`, tiered `createPricingVersion()`)
  - `workers/api/src/routes/m3.ts` (returns tiers in `GET /shops/:shopId/pricing`; `422 UNSUPPORTED_PAPER_SIZE` for A3)
  - `workers/api/tests/helpers/localBindings.ts`, `tests/pricing.test.ts`, `tests/m3Workflow.test.ts`

---

## 3. Verified Examples

| Scenario | Tier Rate | Printed Sides | Physical Sheets | Total |
|---|---:|---:|---:|---:|
| 10-page colour simplex, 2 copies | `1000p` (₹10) | 20 | 20 | `20000p` (**₹200.00**) |
| 10-page colour duplex, 2 copies | `700p` (₹7) | 20 | 10 | `14000p` (**₹140.00**) |
| 101-page B&W duplex, 1 copy | `80p` (₹0.80) | 101 | 51 | `8080p` (**₹80.80**) |
| 11-page B&W simplex, 3 copies | `150p` (₹1.50) | 33 | 33 | `4950p` (**₹49.50**) |
| 101-page colour duplex, 3 copies | `350p` (₹3.50) | 303 | 153 | `106050p` (**₹1060.50**) |

---

## 4. Test & Verification Results

| Suite | Command | Result | Evidence |
|---|---|---|---|
| Root TypeScript typecheck | `npm run typecheck` | **PASS** | `TYPECHECK=0` (all 3 workspaces) |
| Root production build | `npm run build` | **PASS** | `BUILD=0` (Vite 6 + Worker tsc + shared tsc) |
| Vitest suite | `npm test` | **PASS** | **40/40 passed** (`pricing.test.ts` 23, `m3Workflow.test.ts` 5, `uploadSessions.test.ts` 7, `health.test.ts` 5) |
| Wrangler local D1 migration `0003` | `wrangler d1 migrations apply printflow-local --local` | **PASS** | `0003_m3_official_a4_rate_card.sql` ✅ (3 commands) |
| Wrangler local D1 seed & verify | `seed-local-d1.sql` + SQL checks | **PASS** | `v1` rows set `is_active = 0`; `v2` rows set `is_active = 1, is_demo = 0, service_fee_paise = 0, min_order_paise = 0`; **12 tiers** per shop verified |
| Python regression suite | `compileall` + `pytest -q` | **PASS** | `COMPILEALL=0`; **47 passed in 1.66s** |

---

## 5. Ambiguities & Limitations Reported

- **Legacy `pricing_versions` columns retained for additive migration safety:** `a4_bw_per_page_paise`, `a4_color_per_page_paise`, `a3_bw_per_page_paise`, `a3_color_per_page_paise`, `duplex_policy`, and `duplex_discount_per_sheet_paise` remain in `0002` table definition so historical rows and migrations stay intact; **active quoting reads exclusively from `pricing_tiers`**.
- **A3 pricing:** Intentionally unconfigured; returns `422 UNSUPPORTED_PAPER_SIZE` until official A3 rates are provided.
- **Orientation:** Portrait and landscape share the same A4 rate card per page-side (no surcharge configured).

---

## 6. Zero-Cost Policy Cost Audit (`₹0` Budget)

| Service / Tool | Local or Remote | Account Required | Payment Details Required | Can Incur Charges | Notes |
|---|---|---|---|---|---|
| Wrangler local D1 (`--local`) | Local | No | No | No | Local SQLite migration `0003` & seed |
| Vitest + `node:sqlite` + pytest | Local | No | No | No | Open-source / built-in runtimes |
| Remote Cloudflare / Razorpay / Paid APIs | **Not used** | N/A | N/A | No | Strictly prohibited under ₹0 policy |

**Total cost:** `₹0`.

---

## Final Status

**PASS** — Official A4 tiered rate card is active, all 40 Vitest + 47 Python tests pass, historical quote snapshots are preserved, A3 fails cleanly with `422 UNSUPPORTED_PAPER_SIZE`, and development cost remains `₹0`.
