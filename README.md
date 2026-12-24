# PrintFlow

**Smart printing. Zero waiting.**

PrintFlow is a self-service QR photocopy and smart printing platform designed for campus print shops and automated kiosks. Students scan a shop QR code, upload a document from their phone, review a quote, pay securely via UPI/Razorpay, and collect finished prints from an access-controlled locker compartment.

> **Current status:** Milestone **M0 (Foundation)**. This repository contains the monorepo scaffold, shared contracts, minimal landing web app, Hono API worker foundation, Windows Python print agent skeleton, ESP32 locker controller stub, and architecture documentation. No real payments, document uploads, physical printing, or hardware actuation are enabled in M0.

## Repository Layout

```text
PrintFlow/
├── apps/
│   └── student-web/          # React + TypeScript + Vite + Tailwind student web app
├── workers/
│   └── api/                  # Cloudflare Workers (Hono) API foundation
├── packages/
│   └── shared/               # @printflow/shared constants, Zod schemas & TS types
├── agent/
│   └── printflow-agent/      # Python 3.11 Windows print agent foundation
├── hardware/
│   └── locker-controller/    # ESP32 locker controller firmware stub & protocol spec
├── docs/                     # Architecture, database, API, security & workflow docs
├── scripts/
│   └── verify-structure.ps1  # Quick monorepo structure check script
├── package.json              # npm workspaces root configuration
├── tsconfig.base.json        # Strict shared TypeScript configuration
├── .env.example              # Placeholder environment variables (no real secrets)
├── .editorconfig
├── .gitignore
└── LICENSE                   # MIT License
```

## Prerequisites

- **Node.js** `>= 20.0.0` and **npm** `>= 10.0.0`
- **Python 3.11** (for `agent/printflow-agent`)
- **PlatformIO CLI** (optional, for `hardware/locker-controller`)

## Quick Start

### 1. Install JavaScript / TypeScript Workspaces

From the repository root:

```powershell
npm install
```

Copy the example environment file if you need local overrides (never commit real secrets):

```powershell
Copy-Item .env.example .env
```

### 2. Run Root Workspace Commands

```powershell
# Type-check all workspaces
npm run typecheck

# Build all workspaces
npm run build

# Lint all workspaces
npm run lint

# Run workspace tests
npm run test

# Verify expected monorepo structure
npm run verify:structure
```

### 3. Run Frontend & Backend Locally

```powershell
# Student web app (Vite dev server)
npm run dev:web

# API worker (Wrangler local dev)
npm run dev:api
```

### 4. Set Up the Windows Print Agent (Python 3.11)

```powershell
cd agent/printflow-agent
py -3.11 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt

# Run M0 health/readiness check
python -m src.main

# Run foundation tests
pytest
```

## Documentation

See [`docs/`](./docs/) for detailed design documentation:

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — System architecture & diagrams
- [`docs/DATABASE.md`](./docs/DATABASE.md) — Proposed D1 (SQLite) schema & ER diagram
- [`docs/API.md`](./docs/API.md) — Planned REST API contracts
- [`docs/SECURITY.md`](./docs/SECURITY.md) — Security model & engineering principles
- [`docs/HARDWARE.md`](./docs/HARDWARE.md) — Locker controller & enclosure safety design
- [`docs/PRINTING_WORKFLOW.md`](./docs/PRINTING_WORKFLOW.md) — End-to-end print job lifecycle
- [`docs/PAYMENT_WORKFLOW.md`](./docs/PAYMENT_WORKFLOW.md) — Razorpay/UPI payment & webhook flow
- [`docs/COLLECTION_WORKFLOW.md`](./docs/COLLECTION_WORKFLOW.md) — Secure compartment collection flow
- [`docs/DEVELOPMENT_ROADMAP.md`](./docs/DEVELOPMENT_ROADMAP.md) — Milestones M0–M10
- [`docs/SETUP.md`](./docs/SETUP.md) — Detailed Windows local development setup

## License

Licensed under the [MIT License](./LICENSE).
