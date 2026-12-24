# PrintFlow Agent (M0 Foundation)

Windows Python 3.11 print agent foundation for PrintFlow.

> **M0 Scope Note:** This milestone provides only the project skeleton, Pydantic configuration, structured JSON logging, health reporting, SQLite ledger schema stub, and abstract interface contracts. **No real printing, no ESP32 electrical/serial commands, and no Windows Service installation are performed in M0.**

## Prerequisites

- Windows 10/11
- Python 3.11 installed (available via `py -3.11`)

## Setup (Windows PowerShell)

```powershell
cd agent\printflow-agent

# 1. Create a Python 3.11 virtual environment
py -3.11 -m venv .venv

# 2. Activate the virtual environment
.\.venv\Scripts\Activate.ps1

# 3. Upgrade pip and install dependencies
python -m pip install --upgrade pip
pip install -r requirements.txt
```

## Configuration

Copy the placeholder configuration for local development (never commit real secrets):

```powershell
Copy-Item .env.example .env
```

A reference YAML template is also provided at `config/agent.example.yaml`.

Environment variables use the `PRINTFLOW_` prefix (for example `PRINTFLOW_ENV`, `PRINTFLOW_SHOP_ID`, `PRINTFLOW_STATION_ID`, `PRINTFLOW_API_BASE_URL`, `PRINTFLOW_SQLITE_PATH`, `PRINTFLOW_LOG_LEVEL`, `PRINTFLOW_POLL_INTERVAL_SECONDS`).

## Run (M0)

```powershell
python -m src.main
```

In M0, `src.main` loads settings, configures structured JSON logging, checks component health/interface readiness, logs version + environment + readiness, and exits cleanly with status code `0`. It does not submit print jobs, send locker commands, or install a Windows Service.

## Test

```powershell
pytest
```

Or using the standard library runner if `pytest` is unavailable:

```powershell
python -m unittest discover -s tests
```

## Project Layout

```text
printflow-agent/
├── config/agent.example.yaml
├── logs/.gitkeep
├── requirements.txt
├── .env.example
├── src/
│   ├── __init__.py
│   ├── config.py
│   ├── logging_config.py
│   ├── main.py
│   ├── cloud/client.py
│   ├── conversion/converter.py
│   ├── hardware/locker.py
│   ├── monitoring/health.py
│   ├── printing/discovery.py
│   ├── queue/ledger.py
│   ├── security/crypto.py
│   └── service/windows_service.py
└── tests/
    └── test_foundation.py
```
