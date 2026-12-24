# PrintFlow Local Setup Guide (Windows)

This guide covers setting up the **PrintFlow M0 foundation** on Windows 10/11 using PowerShell.

---

## 1. Prerequisites

- **Node.js** 20 LTS or newer + **npm** 10+
- **Python** 3.11 (recommended for `agent/printflow-agent` and `pywin32` compatibility)
- **Git**
- *(Optional, for ESP32 firmware checks)* **PlatformIO CLI** (`pio`)

Verify installed versions:
```powershell
node -v
npm -v
py -3.11 --version
```

---

## 2. Node / npm Workspace Setup

From the repository root (`D:\computer\Projects\PrintFlow`):

```powershell
# Install all workspace dependencies (apps/*, workers/*, packages/*)
npm install

# Run typecheck, build, and lint across workspaces
npm run typecheck
npm run build
npm run lint
```

### Environment Configuration
Copy `.env.example` to `.env` if you need local overrides (never commit `.env` or real secrets):
```powershell
Copy-Item .env.example .env
```

---

## 3. Running Frontend & Backend Locally

### Frontend (`apps/student-web`)
```powershell
npm --workspace=@printflow/student-web run dev
```
Open the URL printed by Vite (default `http://localhost:5173`). Test shop query parsing with `http://localhost:5173/?shop=DEMO-SHOP`.

### Backend API (`workers/api` — Wrangler Local Dev)
```powershell
npm --workspace=@printflow/api run dev
```
Verify implemented M0 routes (default `http://localhost:8787`):
```powershell
Invoke-RestMethod http://localhost:8787/health
Invoke-RestMethod http://localhost:8787/api/v1
```

Run backend route tests:
```powershell
npm --workspace=@printflow/api test
```

> **Note:** `workers/api/wrangler.toml` contains **local-dev placeholder bindings only** (`DB`, `DOCUMENTS_BUCKET`, `PRINT_JOBS_QUEUE`). No production Cloudflare account or deployment is required in M0.

---

## 4. Python 3.11 Print Agent Setup (`agent/printflow-agent`)

```powershell
cd D:\computer\Projects\PrintFlow\agent\printflow-agent

# Create virtual environment with Python 3.11
py -3.11 -m venv .venv

# Activate virtual environment (PowerShell)
.\.venv\Scripts\Activate.ps1

# Upgrade pip and install dependencies
python -m pip install --upgrade pip
pip install -r requirements.txt

# Run the M0 agent entry point (exits cleanly with 0; NO real printing)
python -m src.main

# Run foundation tests
pytest
```

If `py -3.11` is not available, check installed interpreters with `py -0p` or `python --version`.

---

## 5. Optional: PlatformIO CLI (`hardware/locker-controller`)

PlatformIO is **optional in M0** because the ESP32 firmware is a safe non-energizing stub.

```powershell
# Install PlatformIO CLI inside a dedicated tool environment (optional)
pip install platformio

# Inspect hardware stub project
cd D:\computer\Projects\PrintFlow\hardware\locker-controller
pio --version
# Optional dry build (downloads ESP32 toolchain on first run)
pio run
```

> **Safety Reminder:** Do not flash stub firmware expecting live lock actuation; M0 `include/config.h` pin assignments are **unverified placeholders**.

---

## 6. Troubleshooting

| Issue | Likely Cause | Fix |
|---|---|---|
| PowerShell blocks `Activate.ps1` | Script execution policy | Run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` or invoke `.\.venv\Scripts\python.exe` directly |
| `wrangler dev` fails to bind port `8787` | Port already in use | Stop the conflicting process or pass `--port 8788` |
| `npm run typecheck` fails on `@printflow/shared` | Missing workspace install | Run `npm install` at the repository root `D:\computer\Projects\PrintFlow` |
| `py -3.11` not found | Different Python version installed | Install Python 3.11 from python.org / winget (`winget install Python.Python.3.11`) |
| `pywin32` install fails on Linux/WSL | Windows-only dependency | Install inside native Windows Python (`sys_platform == "win32"` marker handles this automatically) |
| Student web shows API offline | `workers/api` not running locally | Start `npm --workspace=@printflow/api run dev` in a separate terminal |
