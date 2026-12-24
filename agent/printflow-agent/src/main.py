"""CLI entry point for the PrintFlow Windows print agent (M0 health + M1 local engine).

Running with no arguments preserves M0 behavior (reports health and exits 0).
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence

from src.cloud.agent_client import AuthenticatedAgentClient
from src.cloud.orchestrator import AgentJobOrchestrator
from src.config import AgentSettings, load_settings
from src.conversion.pdf_validator import PdfValidator
from src.logging_config import configure_logging
from src.monitoring.health import build_health_report
from src.printing.engine import LocalPrintingEngine
from src.printing.models import PrintSettings
from src.printing.win32_discovery import PrinterDiscoveryService
from src.queue.ledger import JobNotFoundError, JobState, LedgerError, SQLiteJobLedger
from src.security.secret_store import (
    SecretStoreError,
    StationCredentials,
    WindowsCredentialSecretStore,
)


def _print_json(payload: object) -> None:
    print(json.dumps(payload, indent=2))


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m src.main",
        description="PrintFlow local Windows printing engine CLI (M1).",
    )
    sub = parser.add_subparsers(dest="command")

    # printers
    printers_parser = sub.add_parser("printers", help="Discover and inspect printers.")
    printers_sub = printers_parser.add_subparsers(dest="action", required=True)
    printers_sub.add_parser("list", help="List installed Windows printers.")
    printers_sub.add_parser("status", help="Show printer discovery health status.")

    # pdf
    pdf_parser = sub.add_parser("pdf", help="Inspect and validate PDF files.")
    pdf_sub = pdf_parser.add_subparsers(dest="action", required=True)
    pdf_inspect = pdf_sub.add_parser("inspect", help="Validate a PDF without modifying it.")
    pdf_inspect.add_argument("path", help="Path to local PDF file.")

    # jobs
    jobs_parser = sub.add_parser("jobs", help="Inspect and reconcile SQLite ledger jobs.")
    jobs_sub = jobs_parser.add_subparsers(dest="action", required=True)
    jobs_list = jobs_sub.add_parser("list", help="List recorded print jobs.")
    jobs_list.add_argument(
        "--state",
        choices=[s.value for s in JobState],
        default=None,
        help="Optional job state filter.",
    )
    jobs_list.add_argument("--limit", type=int, default=50, help="Maximum jobs to show.")
    jobs_status = jobs_sub.add_parser("status", help="Show status for a single job.")
    jobs_status.add_argument("job_id", help="Internal PrintFlow job ID.")
    jobs_sub.add_parser(
        "recover",
        help="Mark stale in-flight SUBMITTING jobs as UNKNOWN (never auto-retries).",
    )
    jobs_reconcile = jobs_sub.add_parser(
        "reconcile",
        help="Explicitly reconcile an UNKNOWN job to COMPLETED, FAILED, or CANCELLED.",
    )
    jobs_reconcile.add_argument("job_id", help="Internal PrintFlow job ID.")
    jobs_reconcile.add_argument(
        "--state",
        required=True,
        choices=["COMPLETED", "FAILED", "CANCELLED"],
        help="Verified final resolution state.",
    )
    jobs_reconcile.add_argument("--note", default=None, help="Optional operator note.")

    # print
    print_parser = sub.add_parser("print", help="Validate and submit local PDF print jobs.")
    print_sub = print_parser.add_subparsers(dest="action", required=True)
    print_submit = print_sub.add_parser("submit", help="Submit a validated PDF to a printer.")
    print_submit.add_argument("path", help="Path to local PDF file.")
    print_submit.add_argument("--printer", default=None, help="Target printer name or ID.")
    print_submit.add_argument("--copies", type=int, default=1, help="Number of copies (1-100).")
    print_submit.add_argument("--color", action="store_true", help="Request color printing.")
    print_submit.add_argument("--duplex", action="store_true", help="Request duplex printing.")
    print_submit.add_argument(
        "--paper-size",
        default="A4",
        help="Requested paper size (default: A4).",
    )
    print_submit.add_argument(
        "--idempotency-key",
        default=None,
        help="Unique key to prevent accidental duplicate submission.",
    )
    print_submit.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate PDF and printer selection without touching the spooler.",
    )

    # agent (M4 authenticated bridge)
    agent_parser = sub.add_parser("agent", help="M4 authenticated cloud-to-agent commands.")
    agent_sub = agent_parser.add_subparsers(dest="action", required=True)
    agent_enroll = agent_sub.add_parser("enroll", help="Save station credentials in OS secret store.")
    agent_enroll.add_argument("--station-id", required=True)
    agent_enroll.add_argument("--shop-id", required=True)
    agent_enroll.add_argument("--credential-id", required=True)
    agent_enroll.add_argument("--secret", required=True, help="One-time station HMAC secret.")
    agent_sub.add_parser("status", help="Show enrollment and agent health status.")
    agent_sub.add_parser("poll", help="Run a single authenticated poll and process cycle.")
    agent_run = agent_sub.add_parser("run", help="Continuously poll until interrupted (Ctrl+C).")
    agent_run.add_argument("--max-cycles", type=int, default=None)
    agent_jobs = agent_sub.add_parser("jobs", help="Inspect local ledger jobs.")
    agent_jobs_sub = agent_jobs.add_subparsers(dest="jobs_action", required=True)
    agent_jobs_sub.add_parser("list", help="List local print jobs.")
    aj_status = agent_jobs_sub.add_parser("status", help="Inspect a local print job.")
    aj_status.add_argument("job_id")
    aj_reconcile = agent_jobs_sub.add_parser("reconcile", help="Reconcile an UNKNOWN local job.")
    aj_reconcile.add_argument("job_id")
    aj_reconcile.add_argument("--state", required=True, choices=["COMPLETED", "FAILED", "CANCELLED"])
    aj_reconcile.add_argument("--note", default=None)

    return parser


def _create_ledger(settings: AgentSettings) -> SQLiteJobLedger:
    ledger = SQLiteJobLedger(settings.sqlite_path)
    ledger.initialize()
    return ledger


def main(argv: Sequence[str] | None = None) -> int:
    """Run the PrintFlow local agent CLI and return a process exit code."""
    parser = _build_parser()
    args = parser.parse_args(list(argv) if argv is not None else [])

    settings = load_settings()
    logger = configure_logging(settings.log_level)

    # Preserve M0 no-arg health check behavior.
    if args.command is None:
        report = build_health_report(settings)
        logger.info(
            "PrintFlow Agent M1 local printing engine initialized; no cloud or hardware I/O performed.",
            extra=report.to_dict(),
        )
        return 0

    if args.command == "printers":
        discovery = PrinterDiscoveryService()
        if args.action == "list":
            printers = discovery.list_printers()
            _print_json([p.to_dict() for p in printers])
            return 0
        if args.action == "status":
            health = discovery.health_check()
            _print_json(health)
            return 0 if health["status"] == "ok" else 1

    if args.command == "pdf" and args.action == "inspect":
        validator = PdfValidator(
            max_size_bytes=settings.max_pdf_size_bytes,
            max_pages=settings.max_pdf_pages,
        )
        result = validator.inspect(args.path)
        _print_json(result.to_dict())
        return 0 if result.is_valid else 1

    if args.command == "jobs":
        ledger = _create_ledger(settings)
        if args.action == "list":
            state_filter = JobState(args.state) if args.state else None
            jobs = ledger.list_jobs(state=state_filter, limit=args.limit)
            _print_json([j.to_dict() for j in jobs])
            return 0
        if args.action == "status":
            engine = LocalPrintingEngine(
                ledger=ledger,
                default_printer_name=settings.default_printer_name,
            )
            job, spooler_info = engine.refresh_job_status(args.job_id)
            if job is None:
                _print_json({"error": "JOB_NOT_FOUND", "job_id": args.job_id})
                return 1
            _print_json(
                {
                    "job": job.to_dict(),
                    "spooler": spooler_info.to_dict() if spooler_info else None,
                }
            )
            return 0
        if args.action == "recover":
            recovered = ledger.recover_stale_jobs(
                stale_after_seconds=settings.stale_job_timeout_seconds
            )
            logger.info(
                "Stale job recovery completed.",
                extra={"recovered_count": len(recovered)},
            )
            _print_json([j.to_dict() for j in recovered])
            return 0
        if args.action == "reconcile":
            try:
                updated = ledger.reconcile_job(
                    args.job_id,
                    resolution_state=JobState(args.state),
                    note=args.note,
                )
            except (JobNotFoundError, LedgerError) as exc:
                _print_json({"error": type(exc).__name__, "message": str(exc)})
                return 1
            _print_json(updated.to_dict())
            return 0

    if args.command == "print" and args.action == "submit":
        try:
            print_settings = PrintSettings(
                copies=args.copies,
                color=args.color,
                duplex=args.duplex,
                paper_size=args.paper_size,
            )
        except ValueError as exc:
            _print_json({"error": "INVALID_PRINT_SETTINGS", "message": str(exc)})
            return 2

        ledger = _create_ledger(settings)
        validator = PdfValidator(
            max_size_bytes=settings.max_pdf_size_bytes,
            max_pages=settings.max_pdf_pages,
        )
        engine = LocalPrintingEngine(
            ledger=ledger,
            validator=validator,
            default_printer_name=settings.default_printer_name,
        )
        outcome = engine.submit_pdf(
            args.path,
            settings=print_settings,
            printer_name=args.printer,
            idempotency_key=args.idempotency_key,
            dry_run=args.dry_run,
        )
        logger.info(
            "Local print submit command completed.",
            extra={
                "ok": outcome.ok,
                "dry_run": outcome.dry_run,
                "status": outcome.status,
                "job_id": outcome.job.job_id if outcome.job else None,
            },
        )
        _print_json(outcome.to_dict())
        return 0 if outcome.ok else 1

    if args.command == "agent":
        secret_store = WindowsCredentialSecretStore()
        if args.action == "enroll":
            try:
                secret_store.save_credentials(
                    StationCredentials(
                        station_id=args.station_id,
                        shop_id=args.shop_id,
                        credential_id=args.credential_id,
                        secret=args.secret,
                    )
                )
            except SecretStoreError as exc:
                _print_json({"error": "SECRET_STORE_ERROR", "message": str(exc)})
                return 1
            _print_json(
                {
                    "enrolled": True,
                    "station_id": args.station_id,
                    "shop_id": args.shop_id,
                    "credential_id": args.credential_id,
                    "storage": "windows_credential_manager",
                }
            )
            return 0

        if args.action == "status":
            try:
                creds = secret_store.load_credentials(settings.station_id)
            except SecretStoreError as exc:
                _print_json({"error": "SECRET_STORE_ERROR", "message": str(exc)})
                return 1
            _print_json(
                {
                    "enrolled": creds is not None,
                    "station_id": settings.station_id,
                    "shop_id": creds.shop_id if creds else None,
                    "credential_id": creds.credential_id if creds else None,
                    "api_base_url": settings.api_base_url,
                }
            )
            return 0

        if args.action in {"poll", "run"}:
            try:
                creds = secret_store.load_credentials(settings.station_id)
            except SecretStoreError as exc:
                _print_json({"error": "SECRET_STORE_ERROR", "message": str(exc)})
                return 1
            if creds is None:
                _print_json(
                    {
                        "error": "NOT_ENROLLED",
                        "message": f"No credentials found in OS secret store for station '{settings.station_id}'.",
                    }
                )
                return 1

            ledger = _create_ledger(settings)
            engine = LocalPrintingEngine(
                ledger=ledger,
                default_printer_name=settings.default_printer_name,
            )
            client = AuthenticatedAgentClient(
                api_base_url=settings.api_base_url,
                credentials=creds,
            )
            orchestrator = AgentJobOrchestrator(
                client=client,
                engine=engine,
                max_download_bytes=settings.max_pdf_size_bytes,
            )
            if args.action == "poll":
                res = orchestrator.run_once()
                _print_json(
                    {
                        "polled": res.polled,
                        "job_id": res.job_id,
                        "final_status": res.final_status,
                        "error": res.error,
                    }
                )
                return 0 if res.error is None else 1

            try:
                cycles = orchestrator.run_loop(
                    poll_interval_seconds=settings.poll_interval_seconds,
                    max_cycles=args.max_cycles,
                )
                _print_json({"cycles": cycles, "stopped": "clean"})
                return 0
            except KeyboardInterrupt:
                _print_json({"stopped": "interrupted"})
                return 0

        if args.action == "jobs":
            ledger = _create_ledger(settings)
            if args.jobs_action == "list":
                _print_json([j.to_dict() for j in ledger.list_jobs()])
                return 0
            if args.jobs_action == "status":
                job = ledger.get_job(args.job_id)
                if job is None:
                    _print_json({"error": "JOB_NOT_FOUND", "job_id": args.job_id})
                    return 1
                _print_json(job.to_dict())
                return 0
            if args.jobs_action == "reconcile":
                try:
                    updated = ledger.reconcile_job(
                        args.job_id,
                        resolution_state=JobState(args.state),
                        note=args.note,
                    )
                except (JobNotFoundError, LedgerError) as exc:
                    _print_json({"error": type(exc).__name__, "message": str(exc)})
                    return 1
                _print_json(updated.to_dict())
                return 0

    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
