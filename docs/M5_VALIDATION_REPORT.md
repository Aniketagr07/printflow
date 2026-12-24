# PrintFlow — Milestone 5 (M5) Validation Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Milestone:** M5 — Student Web Application (Phone QR Upload, Pricing, Mock Checkout & Order Tracking)  
**Toolchain:** React 19, TypeScript `^5.7.3`, Vite `6.4.6`, Tailwind CSS `3.4.17`, React Router `7`, TanStack Query `5`, Zod `^4.6.7`, Wrangler `3.114.17` (`--local`), Google Chrome (headless `--headless=new`)

---

## 1. UI Pages & Routes Implemented

| Route | Component | Purpose |
|---|---|---|
| `/` (supports `?shop=CAMPUS-01`) | `LandingPage.tsx` | Mobile-first QR shop entry, API-verified shop identity, live Official A4 Rate Card table, PDF file picker + desktop drag-and-drop, real XHR upload progress bar, cancel & retry, privacy notice. |
| `/configure` | `ConfigurePrintPage.tsx` | Authoritative document processing status polling, verified PDF page count display, A4-only print options (Colour/B&W, Simplex/Duplex, Portrait/Landscape, Copies 1–50, unsupported A3 notice), immutable backend quote card + expiration countdown. |
| `/order/:orderId` | `OrderTrackingPage.tsx` | Order summary, clearly labelled **SIMULATED / DEMO** mock checkout (Success / Pending / Failed simulation triggering backend-signed webhook verification), status timeline with TanStack Query polling that stops on terminal states (`PAID`, `FAILED`, `CANCELLED`, `REFUNDED`). |
| `*` | `NotFoundPage.tsx` | Clean fallback route back to `/`. |

---

## 2. Typed API Layer (`apps/student-web/src/api/`)

- `client.ts` — Fetch wrapper with timeout, `AbortController`, and structured `ApiError`.
- `shops.ts` — `GET /api/v1/shops/:shopId/pricing`.
- `uploads.ts` — `POST /api/v1/upload-sessions`, XHR `PUT /:id/upload` (progress + cancel), `POST /:id/complete`, `POST /:id/preflight`, `DELETE /:id`.
- `documents.ts` — `GET /api/v1/documents/:id/processing` (Bearer upload token).
- `quotes.ts` — `POST /api/v1/quotes`, `GET /api/v1/quotes/:id` (shop-scoped).
- `orders.ts` — `POST /api/v1/orders` (client `idempotencyKey`), `GET /api/v1/orders/:id`.
- `payments.ts` — `POST /api/v1/orders/:id/mock-payment` + `POST /api/v1/webhooks/mock-payment` (delivers backend-signed envelope; zero secrets in browser).

---

## 3. Security & Privacy Controls

- **In-memory tokens only:** Upload bearer tokens live strictly inside `PrintFlowContext` React state — never placed in URLs, never written to `localStorage` or `sessionStorage`.
- **Zero internal secrets in bundle:** Automated regex scan of `apps/student-web/dist/` confirmed **`BUNDLE_SECRET_SCAN=CLEAN`** (zero `INTERNAL_PROCESSOR_SECRET`, `MOCK_PAYMENT_WEBHOOK_SECRET`, `STATION_KEY_ENCRYPTION_SECRET`, `X-Internal-Adapter-Key`, `pfsec_`, `pflse_`, `pfdwn_`, or local placeholder secrets).
- **Server authority:** Authoritative page count, A4 tiered pricing, quote totals, and payment verification remain strictly backend-controlled. Frontend cannot mark an order `PAID` directly.
- **No printer selection exposed** to students. **A3** clearly flagged as unsupported.

---

## 4. Verification & Test Results

| Suite | Command / Check | Result | Evidence |
|---|---|---|---|
| Root TypeScript typecheck | `npm run typecheck` | **PASS** | `TYPECHECK=0` (all 3 workspaces) |
| Root production build | `npm run build` | **PASS** | `BUILD=0` (Vite 6: 1766 modules, `433.21 kB` JS / `17.51 kB` CSS) |
| Worker Vitest suite | `npm test` | **PASS** | **44/44 passed in 771ms** |
| Python M0–M4 regression | `compileall` + `pytest -q` | **PASS** | `COMPILEALL=0`; **51/51 passed in 1.14s** |
| Production bundle secret scan | `Select-String` on `apps/student-web/dist/` | **PASS** | `BUNDLE_SECRET_SCAN=CLEAN` |
| Headless Chrome mobile (`390×844`) | `/?shop=CAMPUS-01` vs live `wrangler dev --local` | **PASS** | `headline=True`, `shopResolved=True`, `ratesRendered=True`, `apiOnline=True`, `simBadge=True` |
| Headless Chrome desktop (`1280×800`) | `/` vs live `wrangler dev --local` | **PASS** | `headline=True`, `shopResolved=True`, `ratesRendered=True`, `apiOnline=True`, `simBadge=True` |
| Headless Chrome invalid shop (`390×844`) | `/?shop=NO-SUCH-SHOP` | **PASS** | `headline=True`, `shopResolved=False`, `ratesRendered=False`, `apiOnline=True` |

---

## 5. Known Limitations & Deferred Work

- **Authoritative processing trigger:** For security, `POST /api/v1/documents/:id/process` requires `X-Internal-Adapter-Key` and is intentionally NOT called by the browser. In local dev, the Configure page polls `GET /api/v1/documents/:id/processing` and shows a clear waiting notice until the trusted processor posts the result.
- **Per-student opaque order access token:** Currently `GET /api/v1/orders/:id` scopes by `X-Shop-Id` header if provided; adding a dedicated per-order opaque student bearer token is recommended during security hardening.
- **Interactive Playwright clicking:** Automated Chrome checks verified live rendered DOM on mobile and desktop viewports; clicking through file-picker upload + mock payment buttons inside an interactive browser remains a manual step.
- **Physical locker / QR collection / real Razorpay / remote Cloudflare:** Intentionally excluded from M5.

---

## 6. Zero-Cost Policy Cost Audit (`₹0` Budget)

| Service / Tool | Local or Remote | Account Required | Payment Details Required | Can Incur Charges | Notes |
|---|---|---|---|---|---|
| Vite + React + Tailwind + TanStack Query | Local | No | No | No | Open-source npm packages |
| Wrangler local D1 / R2 (`--local`) | Local | No | No | No | Local emulation only |
| Local Google Chrome (headless) | Local | No | No | No | Installed locally |
| Vitest + Python pytest | Local | No | No | No | Open-source local test runners |
| Remote Cloudflare / Razorpay / Paid APIs | **Not used** | N/A | N/A | No | Strictly prohibited under ₹0 policy |

**Total M5 development cost:** `₹0`.

---

## Final Status

**M5 PASS** — Mobile-first student web app, typed API layer, in-memory token security, Official A4 rate display, immutable quote/order workflow, simulated mock checkout, order tracking, bundle secret scan, headless Chrome checks, and all 44 Vitest + 51 Python regression tests pass with `₹0` cost.
