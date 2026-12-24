# PrintFlow M1 — Local Windows Printing Engine

**Location:** `agent/printflow-agent/`  
**Platform:** Windows 10/11, Python 3.11+  
**Scope:** Local-only printer discovery, PDF validation, printer selection, Windows spooler adapter, SQLite job ledger, crash recovery, and CLI. No Cloudflare, uploads, payments, or locker hardware.

---

## 1. Module Architecture

| Module | Responsibility |
|---|---|
| `src/printing/models.py` | Frozen dataclasses (`PrintSettings`, `DiscoveredPrinter`, `SpoolerJobInfo`, `SpoolerSubmissionResult`), enums (`PrinterStatus`, `SpoolerJobState`), deterministic `make_printer_id()`, `utc_now_iso()`. |
| `src/printing/win32_discovery.py` | Injectable `WindowsPrinterApi`, lazy-imported `PyWin32PrinterApi` (`EnumPrinters`, `GetDefaultPrinter`, `GetPrinter`, `DeviceCapabilities`), and `PrinterDiscoveryService`. |
| `src/conversion/pdf_validator.py` | Read-only `PdfValidator` using `pypdf` (`PdfReader`), `%PDF-` magic header check, full-file SHA-256 hashing, encryption/corruption detection, page/size limits, and page dimensions. |
| `src/printing/selector.py` | `PrinterSelector` enforcing explicit/default selection, availability, paper size, color, and duplex checks without silent incompatible fallback. |
| `src/printing/spooler.py` | Injectable `PrintSpoolerAdapter`, `map_win32_job_status()`, lazy-imported `PyWin32SpoolerAdapter` (`ShellExecute("printto")`, `EnumJobs`, `GetJob`), and `MockSpoolerAdapter`. |
| `src/queue/ledger.py` | `SQLiteJobLedger` with `PRAGMA user_version` migration, WAL mode, unique `idempotency_key`, strict `JobState` FSM, atomic conditional SQL updates, `recover_stale_jobs()`, and explicit `reconcile_job()`. |
| `src/printing/engine.py` | `LocalPrintingEngine` orchestrating validation, selection, `--dry-run`, idempotency, ledger transitions, spooler submission, and status refresh. |
| `src/main.py` | CLI supporting no-arg M0 health check plus `printers`, `pdf`, `jobs`, and `print` subcommands. Logs structured JSON to `stderr`; emits parseable JSON to `stdout`. |

---

## 2. Job State Machine

```text
VALIDATING -> QUEUED | FAILED | CANCELLED
QUEUED     -> SUBMITTING | FAILED | CANCELLED
SUBMITTING -> SUBMITTED | FAILED | UNKNOWN
SUBMITTED  -> SPOOLING | COMPLETED | FAILED | CANCELLED | UNKNOWN
SPOOLING   -> COMPLETED | FAILED | CANCELLED | UNKNOWN
UNKNOWN    -> COMPLETED | FAILED | CANCELLED   (explicit reconciliation ONLY)
COMPLETED, FAILED, CANCELLED -> terminal
```

- **No exactly-once claim:** Physical printing cannot guarantee exactly-once delivery.
- **Duplicate prevention:** Database-level `UNIQUE(idempotency_key)` constraint checked before submission.
- **Crash recovery:** `jobs recover` marks stale in-flight `SUBMITTING` jobs as `UNKNOWN` and **never** automatically resubmits them.
- **Explicit reconciliation:** `UNKNOWN` cannot transition directly back to `SUBMITTING`; an operator must inspect the physical printer/spooler and run `jobs reconcile <JOB_ID> --state <COMPLETED|FAILED|CANCELLED>`.

---

## 3. CLI Usage

```powershell
cd D:\computer\Projects\PrintFlow\agent\printflow-agent
.\.venv\Scripts\Activate.ps1

# Discover printers and check availability
python -m src.main printers list
python -m src.main printers status

# Inspect and validate a PDF (read-only)
python -m src.main pdf inspect "C:\PrintFlow\test.pdf"

# Validate full pipeline without touching the spooler
python -m src.main print submit "C:\PrintFlow\test.pdf" --printer "Microsoft Print to PDF" --dry-run

# Submit a real local job (use only when ready to print)
python -m src.main print submit "C:\PrintFlow\test.pdf" --printer "PRINTER_NAME" --copies 1 --paper-size A4 --idempotency-key "local-test-001"

# Track, recover, and reconcile jobs
python -m src.main jobs list
python -m src.main jobs status JOB_ID
python -m src.main jobs recover
python -m src.main jobs reconcile JOB_ID --state FAILED --note "Verified queue empty"
```

---

## 4. Configuration (`PRINTFLOW_` env prefix)

| Variable | Default | Purpose |
|---|---|---|
| `PRINTFLOW_SQLITE_PATH` | `data/printflow_ledger.db` | Local SQLite ledger file path |
| `PRINTFLOW_LOG_LEVEL` | `INFO` | Structured JSON log level (written to `stderr`) |
| `PRINTFLOW_MAX_PDF_SIZE_BYTES` | `52428800` (50 MiB) | Maximum allowed PDF file size |
| `PRINTFLOW_MAX_PDF_PAGES` | `500` | Maximum allowed PDF page count |
| `PRINTFLOW_STALE_JOB_TIMEOUT_SECONDS` | `300` | Age after which `SUBMITTING` jobs recover to `UNKNOWN` |
| `PRINTFLOW_DEFAULT_PRINTER_NAME` | unset | Optional explicit default printer override |

---

## 5. Known Windows / Driver Limitations

1. **`ShellExecute("printto")` delegation:** Relies on the OS-registered PDF viewer. Arbitrary `DEVMODE` settings (copies, color, duplex, paper size) are **not** guaranteed to be honored uniformly across all viewers and drivers.
2. **Asynchronous spooler Job ID:** `ShellExecute` does not synchronously return a Windows spooler Job ID. The adapter diffs `EnumJobs` before and after submission; if zero or multiple new jobs appear, the job is flagged `uncertain=True` and recorded as `UNKNOWN`.
3. **Spooler status != physical delivery:** `COMPLETED`/`PRINTED` from the Windows Print Spooler does not guarantee the printed sheet landed intact in a physical output tray or compartment.
4. **Driver capability gaps:** Some virtual/network printers omit color, duplex, or paper-size capabilities from `DeviceCapabilities`. Missing capabilities are represented as `None`/`()` and do not cause false-negative rejections.

---

## 6. Manual Physical Printer Verification Procedure

Automated pytest tests run without hardware. When a real USB/network printer is attached:

1. Run `python -m src.main printers status` and confirm the physical printer is `ONLINE` with `is_available: true`.
2. Run `python -m src.main pdf inspect "<path-to-1-page.pdf>"` and verify `is_valid: true` and `page_count: 1`.
3. Run `python -m src.main print submit "<path>" --printer "<NAME>" --dry-run` and confirm `DRY_RUN_READY`.
4. Submit a single test page with `--idempotency-key "manual-001"` and verify physical output.
5. Re-run the exact same command with `--idempotency-key "manual-001"` and confirm `DUPLICATE_REJECTED` (no second sheet printed).
6. Run `python -m src.main jobs status <JOB_ID>` and confirm ledger persistence.
