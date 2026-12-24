# PrintFlow Printing Workflow & Reliability Semantics

**Status:** Workflow Specification (M0 Foundation — No live printing in M0)

> **HONEST RELIABILITY STATEMENT:**  
> **Physical printing is NOT claimed to be strictly *exactly-once*.**  
> Between network drops, Windows Print Spooler crashes, power loss mid-page, and physical paper jams, no software protocol can prove with mathematical certainty that a single sheet of paper was deposited into a tray. PrintFlow instead uses **durable intent logging, lease tokens, spooler reconciliation, and explicit `UNCERTAIN` / manual-review states** to minimize duplicate prints and surface partial failures honestly.

---

## 1. End-to-End Printing Pipeline

```mermaid
flowchart TD
    U["1. Upload to Private R2 (DOCUMENTS_BUCKET)"] --> P["2. Preflight Queued"]
    P --> S["3. Validate Signature & Malware Scan"]
    S -->|Clean| C["4. Sandboxed Convert to PDF & Count Pages"]
    S -->|Infected / Invalid| REJ["REJECTED (Delete File)"]
    C --> Q["5. Server Pricing Quote (pricing_rules)"]
    Q --> PAY["6. Payment Verified via Signed Webhook"]
    PAY --> JQ["7. Job State: PAYMENT_VERIFIED_QUEUED"]
    JQ --> CLM["8. Agent Claims Lease & Assigns Printer"]
    CLM --> LDG["9. Write INTENT to Local SQLite Ledger"]
    LDG --> SP["10. Submit to Windows Print Spooler"]
    SP --> REC["11. Reconcile Spooler Status"]
    REC -->|Spooled Done| RDY["12. READY_FOR_COLLECTION + Issue QR"]
    REC -->|Transient Error| RTY["PRINT_FAILED_RETRYABLE"]
    REC -->|Ambiguous / Jam / Crash| REV["PRINT_FAILED_MANUAL_REVIEW"]
```

---

## 2. Detailed Stages

### 2.1 Upload
1. Student selects file in `apps/student-web`.
2. Backend (`POST /api/v1/documents`) validates extension/MIME allow-list and byte size limit, creates a `documents` row (`UPLOAD_PENDING`), and returns a short-lived private R2 upload URL.
3. Browser uploads bytes directly to `DOCUMENTS_BUCKET`.
4. Client triggers `POST /api/v1/documents/{document_id}/preflight`.

### 2.2 Preflight, Conversion & Page Counting
1. Windows agent (or future dedicated preflight worker) claims the task via `POST /api/v1/agent/documents/claim`.
2. Agent downloads raw bytes into an isolated temp directory.
3. **Validation:** Check magic bytes, SHA-256 hash, size limits, and malware scan (`scan_status`).
4. **Conversion:** Non-PDF files (DOCX, PPTX, images) are converted to normalized PDF via a sandboxed subprocess (e.g., LibreOffice headless with strict timeouts and macros disabled).
5. **Page Counting:** Authoritative page count is extracted from the normalized PDF using `pypdf`. Password-protected, corrupted, or page-bomb PDFs are marked `REJECTED`.
6. Agent uploads the normalized PDF to R2 and posts `POST /api/v1/agent/documents/{id}/result`.

### 2.3 Pricing
- Student chooses copies, page range, paper size, color mode, and duplex mode.
- Backend computes `amount_paise` strictly from `pricing_rules` and verified `effective_pages` (never trusting client calculations).
- Creating a job (`POST /api/v1/jobs`) locks the pricing snapshot onto `print_jobs`.

### 2.4 Payment Verification & Queueing
- Only a cryptographically verified webhook (`POST /api/v1/payments/webhook`) transitions `print_jobs.status` from `AWAITING_PAYMENT` → `PAYMENT_VERIFIED_QUEUED`.
- A message hint is optionally pushed to `PRINT_JOBS_QUEUE`; D1 remains the authoritative queue state.

### 2.5 Printer Assignment & Leasing
- Agent requests `POST /api/v1/agent/jobs/claim`.
- Backend selects an eligible job whose requirements (`supports_color`, `supports_duplex`, `paper_size`) match a `READY` printer **whose dedicated compartment is `AVAILABLE`**.
- Job is leased atomically with `lease_owner_station_id` and `lease_expires_at` to prevent two stations from claiming the same job simultaneously.

### 2.6 Local Job Ledger (Crash Recovery & Duplicate Prevention)
Before invoking the Windows Print Spooler, the agent **must** write a durable row to its local SQLite ledger (`agent/printflow-agent/src/queue/ledger.py`):
- `local_ledger_id` (UUID)
- `job_id`
- `printer_name`
- `state` (`INTENT_RECORDED` → `SUBMITTED` → `PRINTING` → `SPOOLED_DONE` | `FAILED` | `UNCERTAIN`)
- `spooler_job_id`
- `updated_at`

The agent acknowledges receipt (`POST /api/v1/agent/jobs/{id}/ack`). If the agent restarts after writing `INTENT_RECORDED` or `SUBMITTED`, it reconciles with the Windows Print Spooler **before** ever re-submitting a job.

### 2.7 Spooler Execution & Reconciliation
- Print jobs are submitted via `pywin32` / Windows Print Spooler using the normalized PDF (never raw unverified user files).
- Agent polls spooler job status (`JOB_STATUS_PRINTING`, `JOB_STATUS_ERROR`, `JOB_STATUS_PAPEROUT`, `JOB_STATUS_JAMMED`, completion/disappearance) and reports progress via `POST /api/v1/agent/jobs/{id}/status`.
- Note: A spooler reporting "job removed from queue" does **not** guarantee physical paper integrity; it only indicates the spooler finished handing data to the printer driver.

### 2.8 Failure Recovery & Escalation
| Scenario | Classification | Action |
|---|---|---|
| Network drop before `INTENT_RECORDED` | Safe to retry | Lease expires; job returns to `PAYMENT_VERIFIED_QUEUED` |
| Failure before spooler accepted bytes | `PRINT_FAILED_RETRYABLE` | Retry up to max attempts with backoff |
| Paper out / door open | Paused / recoverable | Alert operator; hold compartment; resume or reassign |
| Crash or disconnect **after** `SUBMITTED` | `UNCERTAIN` | **Do NOT auto-reprint blindly.** Escalate to `PRINT_FAILED_MANUAL_REVIEW` for operator check or refund |
| Infected / corrupt PDF | Non-retryable | Reject and trigger refund workflow if already paid |
