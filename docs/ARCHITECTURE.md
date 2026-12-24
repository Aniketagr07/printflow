# PrintFlow System Architecture

**Status:** Architecture Specification (M0 Foundation)  
**Scope:** End-to-end architecture across Student Web App, Cloudflare Backend, Windows Print Agent, Printers, and ESP32 Locker Controller.

> **M0 Boundary:** Only the monorepo foundation, minimal landing page (`apps/student-web`), Hono API health/discovery routes (`workers/api`: `GET /health`, `GET /api/v1`), Python agent skeleton (`agent/printflow-agent`), and ESP32 stub firmware (`hardware/locker-controller`) exist in M0. Full upload, payment, print execution, and locker actuation workflows are planned across M1–M10.

---

## 1. System Overview

PrintFlow is a self-service QR photocopy and document printing platform built around four decoupled runtime tiers:

1. **Student Web App (`apps/student-web`)** — Mobile-first React + TypeScript + Vite SPA served statically (Cloudflare Pages). Students scan a shop QR code (`?shop=<SHOP_ID>`), upload documents, inspect preflight results and pricing quotes, complete payment, track print progress, and obtain a one-time collection QR code / PIN.
2. **Cloud Control Plane (`workers/api`)** — Cloudflare Workers application using Hono, TypeScript, D1 (SQLite), R2 (private object storage), and Queues. It is the **sole system of record** for document metadata, quotes, orders, verified payments, job state transitions, agent registration, and collection authorizations.
3. **Windows Print Agent (`agent/printflow-agent`)** — Python 3.11 service installed on a local shop PC connected to physical printers (USB / LAN) and the ESP32 locker controller. It polls/claims preflight and print tasks over outbound HTTPS, converts documents locally in a sandboxed process, writes to the Windows Print Spooler, maintains a local SQLite crash-recovery ledger, and relays authenticated commands to the locker controller.
4. **Locker Controller Hardware (`hardware/locker-controller`)** — Dedicated ESP32 microcontroller managing electronic locks, door-open/closed reed or micro-switches, an optional local QR scanner, status indicators, and health telemetry for physical output compartments.

Shared types, constants, and Zod validation schemas live in `packages/shared` (`@printflow/shared`).

---

## 2. High-Level Architecture Diagram

```mermaid
flowchart LR
    subgraph Student["Student Device (Browser)"]
        WEB["Student Web App (React + Vite)"]
    end

    subgraph CF["Cloudflare Edge (Control Plane)"]
        API["Hono API Worker (workers/api)"]
        D1["D1 Database (SQLite)"]
        R2["R2 Bucket (DOCUMENTS_BUCKET - Private)"]
        Q["Cloudflare Queues (PRINT_JOBS_QUEUE)"]
    end

    subgraph Ext["External Services"]
        PG["Payment Gateway (Razorpay / UPI)"]
    end

    subgraph Shop["Shop Premises (LAN / USB)"]
        AGENT["Windows Print Agent (Python 3.11)"]
        LEDGER["Local SQLite Job Ledger"]
        CONV["Sandboxed Converter (LibreOffice / pypdf)"]
        SPOOL["Windows Print Spooler"]
        PRINTER["Physical Printers (USB / TCP 9100)"]
        ESP["ESP32 Locker Controller"]
        LOCKS["Locks, Door Sensors & QR Scanner"]
    end

    WEB -->|"HTTPS JSON + Presigned Upload"| API
    WEB -->|"Checkout SDK (Public Key Only)"| PG
    PG -->|"Signed Webhook (Sole Paid Authority)"| API
    API -->|"SQL Queries"| D1
    API -->|"Object I/O / Presigned URLs"| R2
    API -->|"Enqueue Jobs"| Q
    Q -.->|"Dispatch / Retry Hint"| API

    AGENT -->|"Outbound HTTPS (mTLS / HMAC)"| API
    AGENT -->|"Short-Lived Download"| R2
    AGENT --> LEDGER
    AGENT --> CONV
    AGENT --> SPOOL
    SPOOL --> PRINTER
    AGENT <-->|"Authenticated Local Serial / LAN"| ESP
    ESP <--> LOCKS
```

---

## 3. Component Separation & Responsibilities

### 3.1 Frontend (`apps/student-web`)
- **Stack:** React, TypeScript, Vite, Tailwind CSS, React Router, TanStack Query, Zod, Lucide React.
- **Responsibilities:**
  - Read shop identity from QR URL parameters (e.g., `?shop=DEMO-SHOP`).
  - Upload files directly to private storage via server-issued upload targets (no public bucket exposure).
  - Display server-verified page counts, print options, and authoritative quotes.
  - Launch payment checkout using **public** gateway keys only.
  - Poll/stream job status and render the one-time collection QR code.
- **Explicit Non-Responsibilities:** Never holds payment secrets, never computes authoritative pricing, never decides whether a payment succeeded, and never communicates directly with printers or ESP32 hardware.

### 3.2 Backend (`workers/api`)
- **Stack:** Cloudflare Workers, Hono, TypeScript, D1, R2, Queues.
- **Bindings (configured in `workers/api/wrangler.toml`, local placeholders in M0):**
  - `DB` — D1 SQLite database.
  - `DOCUMENTS_BUCKET` — Private R2 bucket for raw uploads and normalized PDFs.
  - `PRINT_JOBS_QUEUE` — Cloudflare Queue for asynchronous orchestration and retry signaling.
- **Responsibilities:**
  - Validate requests, enforce rate limits, and verify authentication/authorization.
  - Issue short-lived upload/download permissions for private R2 objects.
  - Compute authoritative pricing from `pricing_rules` and verified preflight metrics.
  - Verify payment gateway webhooks cryptographically before releasing any paid print job.
  - Manage job state machine, idempotency keys, agent leasing, and audit event logs.
  - Issue and redeem single-use collection QR tokens and hashed collection PINs.

### 3.3 Windows Print Agent (`agent/printflow-agent`)
- **Stack:** Python 3.11, `pywin32`, `requests`, `pypdf`, `pydantic`, `pydantic-settings`, `tenacity`, `cryptography`, `pytest`.
- **Responsibilities:**
  - Operate **outbound-only** against the Cloudflare API (no inbound port forwarding on shop routers).
  - Register the station, send periodic heartbeats, fetch station config, and sync discovered printers.
  - Claim preflight tasks, download files into an isolated temp directory, validate file signatures, convert non-PDF formats in a sandboxed subprocess (e.g., LibreOffice headless), count pages accurately, and upload normalized PDFs + metadata.
  - Claim released `print_jobs`, record intent in the local SQLite ledger **before** calling the Windows Print Spooler, reconcile spooler status, and report completion or failure.
  - Communicate with the local ESP32 locker controller over an authenticated channel to unlock assigned compartments, monitor door sensors, report QR scans, and stream hardware health events.
  - Cleanly shred/delete temporary document files after job completion or failure.

### 3.4 Printer & Hardware Layer (`hardware/locker-controller`)
- **Printers:** Connected via USB or local LAN (RAW/TCP 9100, IPP, or Windows driver queues). Managed exclusively through the Windows Print Spooler abstraction.
- **ESP32 Locker Controller:** Handles physical compartment lock actuation, magnetic door sensors, optional QR barcode scanner input, status LEDs, and emergency unlock state reporting. A standard printer output tray is **not** a secure compartment; physical enclosure engineering is required (see [`HARDWARE.md`](HARDWARE.md)).

---

## 4. End-to-End Request & Print Data Flow

```mermaid
sequenceDiagram
    actor S as Student
    participant W as Student Web
    participant A as Hono API (Workers)
    participant R as R2 (Private)
    participant P as Payment Gateway
    participant G as Windows Agent
    participant L as Local Spooler / Printer
    participant E as ESP32 Locker

    S->>W: Scan Shop QR (?shop=ID) & Select File
    W->>A: POST /documents
    A-->>W: document_id + short-lived upload URL
    W->>R: Upload file (private object)
    W->>A: POST /documents/{id}/preflight
    G->>A: POST /agent/documents/claim
    A-->>G: Document task + short-lived download URL
    G->>R: Download raw file
    G->>G: Validate signature, convert & count pages
    G->>R: Upload normalized PDF (if converted)
    G->>A: POST /agent/documents/{id}/result
    W->>A: POST /quotes
    A-->>W: Authoritative quote (amount, breakdown)
    S->>W: Confirm print options & Pay
    W->>A: POST /jobs & POST /payments/create
    A-->>W: job_id + gateway order_id
    S->>P: Complete UPI / Card payment
    P->>A: POST /payments/webhook (HMAC signed)
    A->>A: Verify signature + idempotency, release job
    G->>A: POST /agent/jobs/claim
    A-->>G: Job lease + normalized PDF URL
    G->>G: Write intent to local SQLite ledger
    G->>L: Submit job to Windows Print Spooler
    L-->>G: Spooler job ID & state updates
    G->>A: POST /agent/jobs/{id}/status
    A-->>W: Status READY_FOR_COLLECTION + one-time QR
    S->>E: Scan collection QR at locker
    E->>G: Forward scanned token
    G->>A: Verify token & authorize unlock
    A-->>G: Unlock compartment command (one-time)
    G->>E: Authenticated unlock command
    E-->>G: Door opened -> Door closed telemetry
    G->>A: POST /agent/lockers/{id}/status
```

---

## 5. Deployment & Environment Model

| Environment | Frontend | Backend API | Data / Storage | Agent | Hardware |
|---|---|---|---|---|---|
| **Local Dev (M0+)** | Vite dev server (`localhost:5173`) | `wrangler dev` (`localhost:8787`) | Local D1 / R2 emulation via Wrangler | Python 3.11 `.venv` CLI | Stub firmware / bench ESP32 |
| **Staging** | Cloudflare Pages preview | Dedicated staging Worker | Staging D1, R2, Queues | Shop test PC | Bench / prototype enclosure |
| **Production** | Cloudflare Pages custom domain | Production Worker with strict CORS & WAF | Production D1, R2 (lifecycle TTL), Queues | Windows Service (`pywin32`) | Certified enclosure + ESP32 |

### Key Architectural Guarantees & Boundaries
- **Monorepo Layout:** `apps/*`, `workers/*`, `packages/*` managed via npm workspaces; Python agent and ESP32 firmware live in `agent/printflow-agent` and `hardware/locker-controller`.
- **Single Source of Truth:** Only D1 state written by the Hono API is authoritative. Local SQLite on the Windows agent is strictly for crash recovery and duplicate-submission mitigation.
- **No Inbound Exposure at Shops:** Agents always initiate outbound HTTPS connections, avoiding NAT traversal, static IP requirements, and exposed printer ports.
- **Physical Print Reality:** Physical printing cannot be guaranteed strictly *exactly-once* across paper jams, power loss, and driver crashes; see [`PRINTING_WORKFLOW.md`](PRINTING_WORKFLOW.md) for at-least-once / reconciled execution semantics.
