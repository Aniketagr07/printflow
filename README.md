# PrintFlow

**Smart printing. Zero waiting.**

PrintFlow is a self-service QR photocopy and smart printing platform designed for campus print shops and automated kiosks. Students scan a shop QR code, upload a PDF from their phone, configure A4 print options, review a server-verified quote, pay through checkout (currently simulated mock checkout in staging/local), and collect finished prints from an access-controlled locker compartment using a QR collection token.

> **Current status:** Milestones **M0–M7.2.1** implemented and **staging deployed** on Cloudflare Workers Free (`₹0` / zero-cost architecture).
> - **Live Staging URL:** https://printflow-staging.aniket-agr2007.workers.dev (`DEMO-SHOP`)
> - **Production / Real Payments / Physical Hardware:** Not yet enabled. Checkout uses a clearly labelled simulated mock payment provider, printing uses a simulator/mock spooler in automated tests, and locker actuation is backed by D1-authoritative command queues pending ESP32 hardware integration.

## What's Implemented

| Area | Highlights |
|---|---|
| **Student Web App** (`apps/student-web`) | Mobile-first React 19 + TypeScript + Vite 6 + Tailwind CSS + TanStack Query + React Router 7 app. Routes: `/` (QR shop entry, Official A4 rate card, XHR PDF upload with progress/cancel/retry), `/configure` (polling for verified page count, A4 options, immutable quote), and `/order/:orderId` (simulated checkout, separate payment & print status cards, standards-compliant inline SVG QR collection token with one-click reissue). |
| **API Worker** (`workers/api`) | Cloudflare Workers (Hono + Zod + TypeScript) with **D1** (migrations `0001`–`0008`), **encrypted KV** document storage (R2-free Workers Free tier compatible, `5 MiB` max upload, daily write-quota guard), HMAC-SHA256 agent bridge with nonce replay protection, per-order CSPRNG bearer tokens (SHA-256 hashed, constant-time compare), auto-dispatch on verified `payment.succeeded`, and D1-authoritative locker command queues. |
| **Shared Package** (`packages/shared`) | `@printflow/shared` constants, Zod schemas, and strict TypeScript types shared across web and worker workspaces. |
| **Windows Print Agent** (`agent/printflow-agent`) | Python 3.11 agent with PDF validation/processing, HMAC-authenticated cloud client & orchestrator, printing engine + advanced simulator + Win32 discovery, SQLite ledger, local cache, locker simulator, and OS-backed Windows credential store (`secret_store.py`). |
| **Locker Hardware** (`hardware/locker-controller`) | ESP32 firmware stub, protocol specification, and test protocol doc (ready for future physical integration). |
| **CI/CD** (`.github/workflows/deploy-staging.yml`) | GitHub Actions workflow validating typecheck, Vitest, workspace builds, and Wrangler staging dry run on PRs/pushes to `main`, then deploying Worker + static assets to Cloudflare Staging and verifying `/health`. |

## Repository Layout

```text
PrintFlow/
├── .github/workflows/
│   └── deploy-staging.yml    # CI validation + Cloudflare Workers Free staging deploy
├── apps/
│   └── student-web/          # React 19 + TS + Vite + Tailwind student web app
├── workers/
│   └── api/                  # Cloudflare Workers (Hono) API + D1 migrations (0001–0008)
├── packages/
│   └── shared/               # @printflow/shared constants, Zod schemas & TS types
├── agent/
│   └── printflow-agent/      # Python 3.11 Windows print agent, simulator & secret store
├── hardware/
│   └── locker-controller/    # ESP32 locker controller firmware stub & protocol spec
├── docs/                     # Architecture, DB, API, security, workflow & validation reports
│   └── reports/              # M6.1–M7.2.1 & Cloudflare staging audit/deployment reports
├── scripts/
│   └── verify-structure.ps1  # Monorepo structure verification script
├── package.json              # npm workspaces root configuration
├── tsconfig.base.json        # Strict shared TypeScript configuration
├── .env.example              # Placeholder environment variables (no real secrets)
├── .editorconfig
├── .gitignore
└── LICENSE                   # MIT License
```

## Prerequisites

- **Node.js** `>= 20.0.0` (CI uses Node 24) and **npm** `>= 10.0.0`
- **Python 3.11** (for `agent/printflow-agent`)
- **PlatformIO CLI** (optional, for `hardware/locker-controller`)

## Quick Start

### 1. Install JavaScript / TypeScript Workspaces

From the repository root:

```powershell
npm install
```

Copy the example environment file for local overrides (never commit real secrets):

```powershell
Copy-Item .env.example .env
```

### 2. Root Workspace Commands

```powershell
# Type-check all workspaces
npm run typecheck

# Build all workspaces
npm run build

# Lint all workspaces
npm run lint

# Run workspace tests (Vitest)
npm run test

# Verify expected monorepo structure
npm run verify:structure
```

### 3. Run Frontend & API Locally

```powershell
# Student web app (Vite dev server)
npm run dev:web

# API worker (Wrangler local dev with local D1/KV)
npm run dev:api
```

Apply local D1 migrations (`0001`–`0008`) from `workers/api`:

```powershell
cd workers/api
npx wrangler d1 migrations apply printflow-local --local
```

### 4. Set Up & Test the Windows Print Agent (Python 3.11)

```powershell
cd agent/printflow-agent
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt

# Run agent status/readiness check (local cache is diagnostic; D1 is authoritative)
python -m src.main

# Run agent tests
pytest
```

## Staging Deployment

Staging runs on **Cloudflare Workers Free** with `D1` (`printflow-staging-db`), encrypted `KV` (`printflow-staging-documents`, `5 MiB` upload limit, `800 writes/day` D1 quota guard), and static assets served from the same Worker. **R2 is intentionally disabled** to keep hosting at `₹0`.

- Pushes to `main` trigger [`.github/workflows/deploy-staging.yml`](./.github/workflows/deploy-staging.yml), which requires repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
- Staging does **not** auto-run remote D1 migrations from CI.
- Runtime Worker secrets (configured via `wrangler secret put <NAME> --env staging`): `INTERNAL_PROCESSOR_SECRET`, `MOCK_PAYMENT_WEBHOOK_SECRET`, `STATION_KEY_ENCRYPTION_SECRET`, `DOCUMENT_ENCRYPTION_KEY`.
- Health check: `GET https://printflow-staging.aniket-agr2007.workers.dev/health`

## Documentation

### Core Design Docs

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — System architecture & diagrams
- [`docs/DATABASE.md`](./docs/DATABASE.md) — D1 (SQLite) schema & ER diagram
- [`docs/API.md`](./docs/API.md) — REST API contracts
- [`docs/SECURITY.md`](./docs/SECURITY.md) — Security model & engineering principles
- [`docs/HARDWARE.md`](./docs/HARDWARE.md) — Locker controller & enclosure safety design
- [`docs/PRINTING_ENGINE.md`](./docs/PRINTING_ENGINE.md) — Printing engine design
- [`docs/PRINTING_WORKFLOW.md`](./docs/PRINTING_WORKFLOW.md) — End-to-end print job lifecycle
- [`docs/PAYMENT_WORKFLOW.md`](./docs/PAYMENT_WORKFLOW.md) — Payment & webhook flow
- [`docs/COLLECTION_WORKFLOW.md`](./docs/COLLECTION_WORKFLOW.md) — Secure compartment collection flow
- [`docs/DEVELOPMENT_ROADMAP.md`](./docs/DEVELOPMENT_ROADMAP.md) — Milestones M0–M10
- [`docs/ZERO_COST_POLICY.md`](./docs/ZERO_COST_POLICY.md) — `₹0` development & hosting policy
- [`docs/SETUP.md`](./docs/SETUP.md) — Detailed Windows local development setup

### Validation & Deployment Reports

- Milestone reports: [`M0`](./docs/M0_VALIDATION_REPORT.md) · [`M1`](./docs/M1_VALIDATION_REPORT.md) · [`M2`](./docs/M2_VALIDATION_REPORT.md) · [`M3`](./docs/M3_VALIDATION_REPORT.md) · [`M4`](./docs/M4_VALIDATION_REPORT.md) · [`M5`](./docs/M5_VALIDATION_REPORT.md) · [`M6`](./docs/M6_VALIDATION_REPORT.md)
- Advanced reports in [`docs/reports/`](./docs/reports/):
  - [`M6_1_CLOSURE_VALIDATION_REPORT.md`](./docs/reports/M6_1_CLOSURE_VALIDATION_REPORT.md) & [`M6_1_BROWSER_ACCEPTANCE_REPORT.md`](./docs/reports/M6_1_BROWSER_ACCEPTANCE_REPORT.md)
  - [`M6_2_R2_FREE_STORAGE_VALIDATION_REPORT.md`](./docs/reports/M6_2_R2_FREE_STORAGE_VALIDATION_REPORT.md) & [`R2_FREE_STORAGE_ARCHITECTURE_REPORT.md`](./docs/reports/R2_FREE_STORAGE_ARCHITECTURE_REPORT.md)
  - [`M7.1_ADVANCED_PRINTER_SIMULATOR_REPORT.md`](./docs/reports/M7.1_ADVANCED_PRINTER_SIMULATOR_REPORT.md)
  - [`M7.2_SMART_COLLECTION_QR_LOCKER_REPORT.md`](./docs/reports/M7.2_SMART_COLLECTION_QR_LOCKER_REPORT.md) & [`M7.2.1_COLLECTION_INTEGRATION_REPORT.md`](./docs/reports/M7.2.1_COLLECTION_INTEGRATION_REPORT.md)
  - [`CLOUDFLARE_STAGING_DEPLOYMENT_REPORT.md`](./docs/reports/CLOUDFLARE_STAGING_DEPLOYMENT_REPORT.md) & [`M6.3.1_STAGING_CONFIGURATION_HARDENING.md`](./docs/reports/M6.3.1_STAGING_CONFIGURATION_HARDENING.md)

## License

Licensed under the [MIT License](./LICENSE).
