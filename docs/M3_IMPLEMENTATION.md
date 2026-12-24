# PrintFlow M3 — Document Processing, Pricing, Orders & Mock Payments

**Scope:** Local-first authoritative PDF processing adapter, integer-paise shop pricing, immutable quotes, orders with idempotency, and HMAC-verified **simulated** mock payments (`₹0` budget).

---

## 1. Document & Order Lifecycle Distinction

| Stage | Meaning | Ready to Print? |
|---|---|---|
| **Uploaded** | Bytes stored privately in local R2 under an opaque key | No |
| **Screened** (M2 `preflight`) | Non-empty, size-matched, magic-byte header matches allowed MIME type (`screeningOnly: true`) | No |
| **Fully Validated** (M3 `document_processing.status = 'VALIDATED'`) | Python `LocalPdfDocumentProcessor` (reusing M1 `PdfValidator`) confirmed readable, unencrypted PDF, SHA-256 match, and authoritative `page_count` | Eligibility for quoting only |
| **Quoted** | Server-side immutable integer-paise price snapshot tied to `document_sha256` & `pricing_version_id` | No |
| **Ordered** | Single-use unexpired quote atomically consumed; `orders.status = 'AWAITING_PAYMENT'` | No |
| **Paid** | Verified HMAC-SHA256 mock webhook confirmed amount, currency, order binding, and event idempotency (`orders.status = 'PAID'`) | **Not dispatched in M3** (`printDispatched: false`) |
| **Queued for Printing** | Reserved for M4 cloud-to-agent dispatch | M4+ |

---

## 2. Authoritative Document Processing

- **Python adapter:** `agent/printflow-agent/src/conversion/processor.py` defines `DocumentProcessor` ABC and `LocalPdfDocumentProcessor` reusing M1 `PdfValidator`.
- **Format scope:** Authoritative validation in M3 is restricted to **PDF**. Office formats (DOCX/PPTX/XLSX) are explicitly rejected with `UNSUPPORTED_AUTHORITATIVE_FORMAT` until sandboxed LibreOffice conversion and ZIP-bomb defenses land.
- **Result endpoint security:** `POST /api/v1/documents/:id/process` requires `X-Internal-Adapter-Key` matching `INTERNAL_PROCESSOR_SECRET`. No public unauthenticated endpoint accepts page counts.

---

## 3. Integer-Paise Pricing Formulas

All calculations use integer paise (INR minor units) — **zero floating-point math**.

```text
printed_page_sides      = verified_page_count * copies
sheets_per_copy         = duplex ? floor((verified_page_count + 1) / 2) : verified_page_count
physical_sheets         = sheets_per_copy * copies
double_sided_sheets     = (duplex ? floor(verified_page_count / 2) : 0) * copies
billable_impressions    = (duplex && policy == 'PER_SHEET') ? physical_sheets : printed_page_sides
base_amount_paise       = billable_impressions * unit_rate_paise
duplex_discount_paise   = (duplex && policy == 'PER_IMPRESSION_DISCOUNT')
                          ? min(double_sided_sheets * discount_per_sheet_paise, base_amount_paise)
                          : 0
subtotal_paise          = base_amount_paise - duplex_discount_paise + service_fee_paise
min_order_adjustment    = max(0, min_order_paise - subtotal_paise)
total_amount_paise      = subtotal_paise + min_order_adjustment
```

### Example (DEMO Pricing: A4 B&W = 200p, Duplex Discount = 50p/sheet, Min = 500p)
- **10 pages, 2 copies, simplex:** 20 sides, 20 sheets, `20 * 200 = 4000 paise` (₹40.00).
- **10 pages, 2 copies, duplex:** 20 sides, 10 sheets, `4000 - 10 * 50 = 3500 paise` (₹35.00).
- **5 pages, 3 copies, duplex:** Per copy `ceil(5/2) = 3` sheets → **9 physical sheets** (never merged across copies!), 6 double-sided sheets, `3000 - 300 = 2700 paise` (₹27.00).

*(Seeded prices in `scripts/seed-local-d1.sql` are clearly labelled `DEMO` values — not commercial pricing.)*

---

## 4. Mock Payment Gateway (Simulated Only)

- Implemented in `workers/api/src/payments/provider.ts` (`PaymentProvider` + `MockPaymentProvider`, `isSimulated = true`).
- **Sole authority:** `POST /api/v1/orders/:id/mock-payment` NEVER marks an order `PAID`. Only `POST /api/v1/webhooks/mock-payment` with a valid HMAC-SHA256 signature (`X-Mock-Payment-Signature`), matching amount, matching currency, matching `orderId`, and unseen `eventId` may transition an order to `PAID`.
- **No printing triggered:** `orders.printDispatched` is always `false` in M3.
- **No real money:** Razorpay and real UPI are strictly absent.

---

## 5. Local M3 Setup Commands

```powershell
cd D:\computer\Projects\PrintFlow\workers\api
npx wrangler d1 migrations apply printflow-local --local
npx wrangler d1 execute printflow-local --local --file=..\..\scripts\seed-local-d1.sql
npx wrangler dev --local --port 8787
```
