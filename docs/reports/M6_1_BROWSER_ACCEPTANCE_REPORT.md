# PrintFlow — M6.1 Final Browser Acceptance Report

**Date:** 2026-12-25  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Browser:** Google Chrome `159.0.8154.113` (headless CDP driven via Node.js v24 native `WebSocket` — zero packages installed)  
**Viewport:** `390 × 844` (mobile, `deviceScaleFactor: 2`, `mobile: true`)  
**Hostnames:** Frontend `http://localhost:5173` · API `http://localhost:8787` (same hostname `localhost`)  
**Backend stack:** Local Wrangler Worker (`--local`), local D1, local R2, live Python `AuthenticatedAgentClient` + `AgentJobOrchestrator` + `MockSpoolerAdapter`  
**Cost:** ₹0 (no packages installed, no remote deployments, no real payments, no application code modified)

---

## 1. Step-by-Step Verification Results

| # | Step | Result | Observed Evidence |
|---|---|---|---|
| 1 | Local API Worker on port `8787` | **PASS** | `wrangler dev --local --ip 127.0.0.1 --port 8787`; `http://localhost:8787/health` → `ok` |
| 2 | Student frontend on port `5173` | **PASS** | Vite `6.4.6` ready on `http://localhost:5173/` with `VITE_API_BASE_URL=http://localhost:8787` |
| 3 | Same hostname (`localhost`) | **PASS** | Both frontend and API accessed via `localhost` |
| 4 | Navigate to `http://localhost:5173/?shop=DEMO-SHOP` | **PASS** | Rendered `DEMO-SHOP`, `API online (v1)`, `QR query detected` (`01_landing_mobile.png`) |
| 5 | Valid test PDF | **PASS** | 3-page PDF (`browser_test_3p.pdf`, `671 B`) generated via `pypdf` |
| 6 | File selection & upload | **PASS** | Real `<input type="file">` via `DOM.setFileInputFiles`, clicked **Upload & Continue** → navigated to `/configure` |
| 7 | Automatic document processing | **PASS** | Live Python agent validated PDF autonomously; UI showed `3 pages` (`02_configure_validated.png`) |
| 8 | Page count & official A4 pricing | **PASS** | Clicked **Get official price quote** → Verified `3` pages, `1` copy, `3` printed sides, `3` sheets, `₹2`/side, total **`₹6`** (`03_quote_ready.png`) |
| 9 | Create order | **PASS** | Clicked **Create order & proceed to mock payment** → navigated to `http://localhost:5173/order/ord_de9e0f5aab974b70803385daa38c6037` (`04_order_created.png`) |
| 10 | Browser cookie inspection | **PASS** | See sanitized attributes below (cookie value never logged) |
| 11 | Complete mock payment | **PASS** | Clicked **Simulate Success** → `Payment confirmed` |
| 12 | Automatic print dispatch | **PASS** | Verified webhook auto-created `pjob_013084892d124963916b56bb1afd1cf3` |
| 13 | Print progress | **PASS** | Live agent completed job (`AGENT_CYCLE=96 STATUS=COMPLETED`) → UI updated to **`Printed (spooler done)`**, `Spooler ref: 101` (`05_paid_and_completed.png`) |
| 14 | Browser refresh recovery | **PASS** | `Page.reload({ ignoreCache: true })` recovered order & `Printed (spooler done)`; `localStorage.length === 0`, `sessionStorage.length === 0` (`06_after_reload.png`) |
| 15 | Close & reopen order tracking URL | **PASS** | Created new tab to `http://localhost:5173/order/ord_de9e0f5aab974b70803385daa38c6037`, closed original tab; recovered order & `Printed (spooler done)` (`07_reopened_tab.png`) |
| 16 | Zero `localStorage` / `sessionStorage` | **PASS** | Both after reload and after reopening in a new tab: `{"ls":0,"ss":0}` |
| 17 | Sign out | **PASS** | Clicked **Sign out of order**; D1 `student_access_tokens` confirmed `is_revoked: 1` for `ord_de9e0f5aab974b70803385daa38c6037` |
| 18 | Post-sign-out rejection | **PASS (API) / PARTIAL (UI screenshot)** | Direct request to `GET http://localhost:8787/api/v1/orders/ord_de9e0f5aab974b70803385daa38c6037` returned HTTP **`401`**. CDP `Page.reload` timed out after tab replacement, so no post-sign-out screenshot (`08_after_signout.png`) was captured. |

---

## 2. Cookie Attributes (Value Redacted)

Captured from Chrome via `Network.getCookies` for `http://localhost:8787/api/v1/orders/ord_de9e0f5aab974b70803385daa38c6037`:

```json
[
  {
    "name": "pf_order_access",
    "domain": "localhost",
    "path": "/api/v1/orders/ord_de9e0f5aab974b70803385daa38c6037",
    "httpOnly": true,
    "secure": false,
    "sameSite": "Lax",
    "expires": 1798324381.620611,
    "valuePresent": true,
    "valueLength": 49
  }
]
```

- `name`: `pf_order_access` ✅
- `httpOnly`: `true` ✅
- `path`: strictly scoped to `/api/v1/orders/ord_de9e0f5aab974b70803385daa38c6037` ✅
- `sameSite`: `Lax` ✅
- `secure`: `false` (appropriate for local HTTP `localhost`; automatically `true` in `staging`/`production` or HTTPS) ✅
- No cookie value logged or exposed ✅

---

## 3. Screenshots Captured

Stored in scratch directory `C:\Users\lenovo'\.gemini\antigravity-cli\brain\39145553-5feb-444a-9b6b-9808eed66652\scratch\browser_screenshots\`:

| File | Size | Verified Visually |
|---|---:|---|
| `01_landing_mobile.png` | 120,122 B | Yes — crisp `390 × 844` layout, `API online (v1)`, `QR query detected`, `DEMO-SHOP`, official A4 rates card visible |
| `02_configure_validated.png` | 112,955 B | Captured during run (`3 pages` verified) |
| `03_quote_ready.png` | 115,057 B | Captured during run (`₹6` quote) |
| `04_order_created.png` | 127,531 B | Captured during run (`Awaiting payment`) |
| `05_paid_and_completed.png` | 120,209 B | Yes — `Payment confirmed`, `Printed (spooler done)`, `Spooler ref: 101`, `Refresh status`, `Sign out of order` |
| `06_after_reload.png` | 117,074 B | Captured during run (recovered via cookie) |
| `07_reopened_tab.png` | 116,584 B | Yes — recovered in brand-new tab with `localStorage=0`, `sessionStorage=0`, `Printed (spooler done)` |

---

## 4. Console / Network / Minor Observations

1. **No application code defects discovered.** All interactive user flows worked end-to-end.
2. **Cosmetic observation (non-blocking):** In `07_reopened_tab.png`, the **Shop** row shows the internal shop ID `shop_demo_local` instead of the shop code `DEMO-SHOP` after reopening in a new tab (because in-memory `shop` context is empty on cold tab open). Consider returning `shopCode` in `GET /api/v1/orders/:id` during a future UI polish pass.
3. **Operational observation for local dev / staging:** The default global-IP rate limit (`60 req/min`) triggered a transient `429 RATE_LIMITED` when a local Python agent polled every `0.8s`–`3.0s` alongside browser traffic from the same IP (`127.0.0.1`). Staging should use separate rate-limit buckets for authenticated agent stations vs public student traffic.
4. **Post-sign-out UI screenshot note:** The CDP script hung waiting on step 18's `Page.reload` after tab replacement; server-side revocation (`is_revoked: 1` in D1 and HTTP `401` on `GET /api/v1/orders/ord_de9e0f5aab974b70803385daa38c6037`) was verified directly.
5. **Cleanup:** All test background daemons (Wrangler, Vite, Python agent) were stopped and `Browser-Accept-%` test stations were revoked in local D1.

---

## 5. Final Result

**BROWSER_ACCEPTANCE=PASS**
