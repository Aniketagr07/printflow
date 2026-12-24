# PrintFlow — Milestone 1 (M1) Validation Report

**Date:** 2026-12-24  
**Workspace:** `D:\computer\Projects\PrintFlow`  
**Milestone:** M1 — Local Windows Printing Engine (`agent/printflow-agent/`)  
**Platform:** Windows 10/11, Python `3.11.9`, `pywin32`, `pypdf 5.9.0`, `pytest 8.4.2`, Node.js `v24.14.0`

---

## 1. Features Implemented

- **M1.1 Printer discovery (`src/printing/win32_discovery.py`):** Enumerates local and connected Windows printers via `pywin32`, detects default printer, status/offline/paused/error bitmasks, and per-capability color/duplex/paper-size queries with graceful fallback.
- **M1.2 PDF validation (`src/conversion/pdf_validator.py`):** Read-only `pypdf` inspection checking path safety, existence, regular file, non-empty, size limit, `%PDF-` magic header, full-file SHA-256 (streaming 64 KiB chunks), encryption rejection, corruption handling, page limit, and page dimensions.
- **M1.3 Printer selection (`src/printing/selector.py`):** Explicit or default printer selection enforcing availability, paper-size, color, and duplex compatibility without silent fallback.
- **M1.4 Spooler adapter (`src/printing/spooler.py`):** Injectable `PrintSpoolerAdapter`, `map_win32_job_status()`, `PyWin32SpoolerAdapter` (`ShellExecute("printto")`, `EnumJobs`, `GetJob`), and `MockSpoolerAdapter` with explicit driver-limitation documentation.
- **M1.5 & M1.6 SQLite ledger & recovery (`src/queue/ledger.py`):** Persistent WAL-mode SQLite schema (`PRAGMA user_version = 1`), unique `idempotency_key`, strict `JobState` FSM (`VALIDATING`, `QUEUED`, `SUBMITTING`, `SUBMITTED`, `SPOOLING`, `COMPLETED`, `FAILED`, `CANCELLED`, `UNKNOWN`), atomic conditional SQL updates, stale `SUBMITTING` → `UNKNOWN` recovery, and explicit operator reconciliation.
- **M1.7 CLI & orchestration (`src/printing/engine.py`, `src/main.py`):** `printers list|status`, `pdf inspect`, `jobs list|status|recover|reconcile`, and `print submit [--dry-run]`; structured JSON logs directed to `stderr` so `stdout` stays pure JSON.
- **M1.8 Automated tests:** 42 passing tests (7 M0 foundation + 35 new M1 tests) running hardware-free.

---

## 2. Architecture and Modules Created

- **New:** `src/printing/models.py`, `src/printing/win32_discovery.py`, `src/printing/selector.py`, `src/printing/spooler.py`, `src/printing/engine.py`, `src/conversion/pdf_validator.py`
- **New tests:** `tests/test_printer_discovery.py`, `tests/test_pdf_validator.py`, `tests/test_printer_selector.py`, `tests/test_job_ledger.py`, `tests/test_printing_engine.py`, `tests/test_cli.py`
- **New docs:** `docs/PRINTING_ENGINE.md`, `docs/M1_VALIDATION_REPORT.md`
- **Updated:** `src/config.py`, `src/queue/ledger.py`, `src/main.py`, `src/logging_config.py`, `src/monitoring/health.py`, `agent/printflow-agent/README.md`

---

## 3. Files Changed

All code changes stayed strictly within `agent/printflow-agent/` and `docs/`. No Cloudflare, frontend, payment, or ESP32 hardware files were modified.

---

## 4. Dependencies Added or Modified

- **None added.** All M1 features use already-installed `requirements.txt` packages (`pywin32`, `pypdf`, `pydantic`, `pydantic-settings`, `pytest`) and Python stdlib (`sqlite3`, `argparse`, `hashlib`, `dataclasses`, `enum`).
- **M0 technical debt (`TD-01` Zod v4, `TD-02` Wrangler v4, `TD-03` ESLint/Prettier)** was intentionally **deferred** so unrelated JS major upgrades do not destabilize the M1 Python printing engine.

---

## 5. Tests Executed and Exact Results

| Suite | Command | Result | Evidence |
|---|---|---|---|
| Python compile | `python -m compileall -q src` | **PASS** | Exit `0` |
| Python unit & CLI tests | `pytest -v` | **PASS** | **42 passed in 1.68s** (`PYTEST_EXIT=0`) |
| Live Windows printer discovery (read-only) | `python -m src.main printers status` | **PASS** | Discovered 3 installed printers (`status: "ok"`), default `Microsoft Print to PDF` with 54 paper sizes, zero capability errors |
| Root TS typecheck | `npm run typecheck` | **PASS** | `TYPECHECK=0` (all 3 workspaces) |
| Root build | `npm run build` | **PASS** | `BUILD=0` (Vite + Worker + shared) |
| Root tests | `npm test` | **PASS** | `TEST=0` (Vitest **4/4 passed**) |

### Bugs Caught & Fixed During M1 Verification
1. `PrintSettings.__post_init__` in frozen dataclass (caught during hybrid-mode review) → fixed with `object.__setattr__` and whitespace check.
2. `PdfValidator` SHA-256 truncation after first 64 KiB chunk (caught during hybrid-mode review) → fixed to stream entire file while inspecting only first 5 bytes for `%PDF-`.
3. `PyWin32PrinterApi` bitmask cast / handle leak / `pPortName` / `slots=True` `to_dict()` issues (caught during hybrid-mode review) → fixed cleanly.
4. `SQLiteJobLedger.initialize()` `OperationalError: cannot commit` after `executescript()` → fixed by removing explicit `BEGIN`/`COMMIT` around `executescript()`.
5. `main()` parsing `pytest` `sys.argv` when called with no args → changed default to `[]` and passed `sys.argv[1:]` in `__main__`.
6. `configure_logging()` writing logs to `stdout` and breaking JSON CLI piping → switched handler stream to `sys.stderr`.

---

## 6. Mocked vs. Actual Windows Printer Tests

- **Actual Windows API tested (read-only):** `pywin32` `EnumPrinters`, `GetDefaultPrinter`, `OpenPrinter`, `GetPrinter`, and `DeviceCapabilities` verified live against 3 installed Windows virtual printers (`Microsoft Print to PDF`, `OneNote (Desktop)`, `OneNote (Desktop) - Protected`).
- **Mocked (no physical printer attached):** Spooler PDF submission, status refresh cancellation, submission failure, simulated crash `UNKNOWN` recovery, and offline/incompatible capability scenarios were tested with `FakePrinterApi` and `MockSpoolerAdapter`.
- **Not claimed:** No physical sheet was printed during M1 verification. See `docs/PRINTING_ENGINE.md` Section 6 for the manual physical printer test procedure.

---

## 7. Known Printer-Driver Limitations

- `ShellExecute("printto")` relies on the registered PDF viewer and cannot guarantee uniform `DEVMODE` enforcement for copies, color, duplex, or paper size across all drivers.
- `ShellExecute` does not synchronously return a spooler job ID; ambiguous `EnumJobs` diffs are safely marked `UNKNOWN`.
- Windows spooler status `COMPLETED` does not verify physical paper delivery.

---

## 8. Security Considerations

- Read-only PDF inspection; never modifies input files or executes embedded scripts.
- Rejects encrypted, corrupted, empty, oversized, non-PDF-header, null-byte, and over-page-limit files.
- Stores only the filename reference (`Path.name`) and SHA-256 hash in SQLite — no document content logged.
- No unauthenticated network server exposed; local CLI only.
- No secrets logged or stored.

---

## 9. Remaining Bugs

- None known in automated suites (42/42 Python + 4/4 Vitest + TS builds green).

---

## 10. Technical Debt

- **TD-01 (Deferred):** `zod` v4 security upgrade (`GHSA-mrhx-c7xc-m3w5`) — address when implementing M2 API schemas.
- **TD-02 (Deferred):** `wrangler` v4 upgrade — address when introducing local D1 migrations.
- **TD-03 (Deferred):** ESLint + Prettier config for JS workspaces.
- **TD-04 (Deferred):** PlatformIO CLI firmware compile check (target M6/CI).
- **TD-05 (Deferred):** Interactive Playwright E2E test for frontend.
- **TD-06 (Deferred):** Minor `docs/API.md` `localhost` vs `127.0.0.1` wording.
- **M1-TD-01 (New):** Evaluate direct PDF rasterization / SumatraPDF CLI or `win32print` raw spooling adapter if deterministic `DEVMODE` (copies/duplex/color) enforcement is required across heterogeneous shop printers.

---

## 11. Hybrid-Mode Execution Summary

- Local Ollama (`qwen2.5-coder:7b`) was started and used **sequentially** for `models.py` (draft + rewrite), `pdf_validator.py`, `selector.py`, `win32_discovery.py`, and `JobState` / `VALID_TRANSITIONS` / `can_transition` (spooler call timed out after 3m and fell back to direct write). Every Qwen draft was reviewed and bugs caught before integration.

---

## 12. Recommended Next Milestone

**M2 — Database, Private R2 Upload & Preflight API** (or complete manual physical printer test from `docs/PRINTING_ENGINE.md` Section 6 before connecting the agent to cloud polling).

## 13. Zero-Cost Policy Cost Audit (₹0 Budget)

Per `docs/ZERO_COST_POLICY.md`, all M1 services and tools were audited:

| Service / Tool | Local or Remote | Account Required | Payment Details Required | Can Incur Charges | Free-Tier Limits / Notes |
|---|---|---|---|---|---|
| Python 3.11 + `pywin32`, `pypdf`, `pydantic`, `pydantic-settings`, `pytest` | Local | No | No | No | Open-source local runtime & packages |
| SQLite (`sqlite3` stdlib) | Local | No | No | No | Embedded local file (`data/printflow_ledger.db`) |
| Windows Print Spooler (`Microsoft Print to PDF` / `OneNote`) | Local | No | No | No | Built-in OS virtual printers (read-only tested) |
| Node.js, npm, Vite, Vitest, Wrangler (`--dry-run` / local) | Local | No | No | No | Local regression checks only; zero remote deploys |
| Ollama (`qwen2.5-coder:7b`) | Local | No | No | No | Local GPU/CPU inference; zero paid AI APIs |
| Cloudflare remote D1 / R2 / Queues / Workers | **Not used** | N/A | N/A | No | Kept strictly unbound/remote-disabled |
| Razorpay / Payment gateway | **Not used** | N/A | N/A | No | No real credentials or transactions |

**Total M1 development cost:** `₹0`.

---

## Final Status

**M1 CONDITIONAL PASS** — All 42 automated tests, live Windows read-only printer discovery, and root Node.js regression checks passed. Physical paper output verification on a real printer remains a manual step before pilot printing.
