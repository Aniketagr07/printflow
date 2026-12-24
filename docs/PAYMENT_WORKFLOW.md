# PrintFlow Payment Workflow (Razorpay / UPI)

**Status:** Planned Payment Architecture (M3) — **No live payment processing or mock payment bypasses in M0.**

> **CORE AUTHORITY RULE:**  
> **The server-side cryptographically verified payment webhook (`POST /api/v1/payments/webhook`) is the SOLE authority that marks a payment captured and releases a paid `print_job` for printing.**  
> Frontend checkout success callbacks, browser redirects, or client-submitted flags are **UI hints only** and must never release a job.

---

## 1. Payment Lifecycle Sequence

```mermaid
sequenceDiagram
    actor S as Student
    participant W as Student Web
    participant A as Hono API (workers/api)
    participant D as D1 Database
    participant PG as Razorpay / UPI

    S->>W: Confirm print quote & click Pay
    W->>A: POST /api/v1/payments/create (job_id, Idempotency-Key)
    A->>D: Read locked print_jobs.amount_paise
    A->>PG: Create server-side order (exact amount_paise)
    PG-->>A: provider_order_id
    A->>D: Insert payments row (status=CREATED)
    A-->>W: provider_order_id + public_checkout_key
    W->>PG: Open Checkout UI (UPI / Card / Netbanking)
    S->>PG: Authorize & complete payment
    PG-->>W: Client callback (UI polling trigger ONLY)
    W->>A: Poll GET /api/v1/payments/{payment_id}
    PG->>A: POST /api/v1/payments/webhook (raw body + X-Razorpay-Signature)
    A->>A: Verify HMAC signature (constant-time)
    A->>D: Check webhook_events.event_id (idempotency)
    A->>D: Update payments=CAPTURED & print_jobs=PAYMENT_VERIFIED_QUEUED
    A->>D: Append print_events (PAYMENT_VERIFIED)
    A-->>PG: 200 OK
    W->>A: Poll GET /api/v1/jobs/{job_id}/status
    A-->>W: status=PAYMENT_VERIFIED_QUEUED
```

---

## 2. Payment State Machine

| State | Meaning | Transition Authority |
|---|---|---|
| `CREATED` | Order registered with gateway; awaiting student action | `POST /api/v1/payments/create` |
| `PENDING` | Student initiated payment; awaiting settlement | Gateway webhook (`payment.pending`) or timeout |
| `AUTHORIZED` | Funds authorized (if two-step flow used) | Verified webhook (`payment.authorized`) |
| `CAPTURED` | Funds settled and verified — **releases print job** | Verified webhook (`payment.captured` / `order.paid`) |
| `FAILED` | Payment attempt declined or expired | Verified webhook (`payment.failed`) |
| `REFUND_PENDING` | Refund initiated due to unrecoverable print failure / cancellation | Backend refund service |
| `REFUNDED` | Refund confirmed by gateway | Verified webhook (`refund.processed`) |
| `DISPUTED` | Chargeback or payment dispute raised | Verified webhook / manual reconciliation |

---

## 3. Webhook Verification & Idempotency Rules

1. **Raw Body Verification:** Read the raw request body bytes before JSON parsing so whitespace or key ordering never alters the HMAC calculation.
2. **Signature Check:** Compute HMAC-SHA256 using the Worker secret (`RAZORPAY_WEBHOOK_SECRET`) and compare against `X-Razorpay-Signature` using constant-time equality. Invalid signatures return `401` and log `processing_status = REJECTED_SIGNATURE`.
3. **Deduplication:** Insert `provider_event_id` into `webhook_events` with a `UNIQUE` constraint. If the event already exists and was processed, return `200 OK` immediately (`IGNORED_DUPLICATE`) without re-mutating job state.
4. **Amount & Currency Cross-Check:** Verify that `webhook.amount == payments.amount_paise == print_jobs.amount_paise` and `currency` matches before transitioning to `CAPTURED`.
5. **Atomic Transaction:** Use a D1 batch/transaction to update `payments.status = 'CAPTURED'`, `print_jobs.status = 'PAYMENT_VERIFIED_QUEUED'`, and append `print_events` together.

---

## 4. Failure, Timeout & Refund Reconciliation

- **Lost Webhook / Delayed Settlement:** A scheduled reconciliation job queries Razorpay's server-side Fetch Order/Payment API for payments stuck in `PENDING` past a threshold, recording the verified result through the same idempotent transition logic.
- **Paid-but-Failed Print Job:** If a job reaches `PRINT_FAILED_MANUAL_REVIEW` and cannot be safely reprinted (e.g., hardware outage, corrupt file discovered late), staff or automated policy transitions the payment to `REFUND_PENDING`, issues a gateway refund with an idempotency key, and waits for `refund.processed` to mark `REFUNDED`.
- **Double-Click / Duplicate Order Protection:** Enforcing `Idempotency-Key` on `POST /api/v1/payments/create` ensures a single `print_job` does not accidentally generate multiple active payment intents.
- **Never Ship Mock Payment Bypass:** Local development uses gateway test mode or isolated webhook unit tests with synthetic HMAC signatures — never an unauthenticated "mark as paid" endpoint.
