"""CLI entry point for the PrintFlow Windows print agent (M0 health + M1 local engine).

Running with no arguments preserves M0 behavior (reports health and exits 0).
"""

from __future__ import annotations

import argparse
import json
import sys
from collections.abc import Sequence

from pathlib import Path

from src.cloud.agent_client import AuthenticatedAgentClient
from src.cloud.orchestrator import AgentJobOrchestrator
from src.config import AgentSettings, load_settings
from src.conversion.pdf_validator import PdfValidator
from src.logging_config import configure_logging
from src.monitoring.health import build_health_report
from src.printing.engine import LocalPrintingEngine
from src.printing.models import PrintSettings
from src.hardware.locker_sim import VirtualLockerSimulator
from src.printing.simulator import (
    FaultType,
    PrinterMode,
    SimulatedPrinterDiscoveryService,
    SimulatedSpoolerAdapter,
    VirtualPrinterRegistry,
    create_spooler_adapter,
)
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

    # simulator (M7.1 local-only virtual printer admin controls)
    sim_parser = sub.add_parser(
        "simulator",
        help="Local-only M7.1 virtual printer simulator controls (never exposed publicly).",
    )
    sim_sub = sim_parser.add_subparsers(dest="action", required=True)
    sim_sub.add_parser("status", help="Show virtual printers, capabilities, and queue counts.")
    sim_pause = sim_sub.add_parser("pause", help="Pause a virtual printer.")
    sim_pause.add_argument("printer")
    sim_resume = sim_sub.add_parser("resume", help="Resume a virtual printer.")
    sim_resume.add_argument("printer")
    sim_offline = sim_sub.add_parser("offline", help="Set a virtual printer offline.")
    sim_offline.add_argument("printer")
    sim_online = sim_sub.add_parser("online", help="Restore a virtual printer online.")
    sim_online.add_argument("printer")
    sim_fault = sim_sub.add_parser("fault", help="Inject a deterministic fault.")
    sim_fault.add_argument("printer")
    sim_fault.add_argument(
        "--type",
        required=True,
        choices=[f.value for f in FaultType if f != FaultType.NONE],
    )
    sim_clear = sim_sub.add_parser("clear-fault", help="Clear faults on a virtual printer.")
    sim_clear.add_argument("printer")
    sim_speed = sim_sub.add_parser("speed", help="Configure simulated printing speed (pages/sec).")
    sim_speed.add_argument("printer")
    sim_speed.add_argument("--pps", type=float, required=True)
    sim_jobs = sim_sub.add_parser("jobs", help="List persistent simulated job history.")
    sim_jobs.add_argument("--printer", default=None)

    # locker (M7.2 local-only virtual locker simulator admin controls)
    locker_parser = sub.add_parser(
        "locker",
        help="Local-only M7.2 virtual locker simulator controls (no physical hardware).",
    )
    locker_sub = locker_parser.add_subparsers(dest="action", required=True)
    locker_sub.add_parser("status", help="Show locker bank occupancy summary.")
    locker_sub.add_parser("list", help="List all virtual compartments.")
    lk_inspect = locker_sub.add_parser("inspect", help="Inspect one virtual compartment.")
    lk_inspect.add_argument("compartment")
    lk_open = locker_sub.add_parser("open", help="Manually open a compartment door (simulated).")
    lk_open.add_argument("compartment")
    lk_close = locker_sub.add_parser("close", help="Simulate closing a compartment door.")
    lk_close.add_argument("compartment")
    lk_fault = locker_sub.add_parser("fault", help="Inject a simulated locker fault.")
    lk_fault.add_argument("compartment")
    lk_fault.add_argument("--type", default="SENSOR_FAULT", choices=["SENSOR_FAULT", "DOOR_FAULT"])
    lk_clear = locker_sub.add_parser("clear-fault", help="Clear a simulated locker fault.")
    lk_clear.add_argument("compartment")
    locker_sub.add_parser("events", help="List virtual locker event history.")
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
            if settings.printer_mode == PrinterMode.SIMULATED.value:
                sim_registry = VirtualPrinterRegistry(
                    state_path=Path(settings.simulator_state_path)
                )
                engine = LocalPrintingEngine(
                    ledger=ledger,
                    discovery=SimulatedPrinterDiscoveryService(sim_registry),  # type: ignore[arg-type]
                    spooler=SimulatedSpoolerAdapter(
                        registry=sim_registry,
                        speed_multiplier=settings.simulator_speed_multiplier,
                    ),
                    default_printer_name=settings.default_printer_name,
                )
            else:
                engine = LocalPrintingEngine(
                    ledger=ledger,
                    spooler=create_spooler_adapter(PrinterMode.WINDOWS),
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

    if args.command == "simulator":
        registry = VirtualPrinterRegistry(state_path=Path(settings.simulator_state_path))
        try:
            if args.action == "status":
                _print_json(
                    {
                        "mode": PrinterMode.SIMULATED.value,
                        "printers": [
                            {
                                **p.to_dict(),
                                "active_queue": registry.active_job_count(p.printer_id),
                            }
                            for p in registry.list_printers()
                        ],
                    }
                )
                return 0
            if args.action == "pause":
                _print_json(registry.pause(args.printer).to_dict())
                return 0
            if args.action == "resume":
                _print_json(registry.resume(args.printer).to_dict())
                return 0
            if args.action == "offline":
                _print_json(registry.set_offline(args.printer).to_dict())
                return 0
            if args.action == "online":
                _print_json(registry.set_online(args.printer).to_dict())
                return 0
            if args.action == "fault":
                _print_json(registry.set_fault(args.printer, FaultType(args.type)).to_dict())
                return 0
            if args.action == "clear-fault":
                _print_json(registry.clear_fault(args.printer).to_dict())
                return 0
            if args.action == "speed":
                _print_json(registry.set_speed(args.printer, args.pps).to_dict())
                return 0
            if args.action == "jobs":
                _print_json([j.to_dict() for j in registry.list_job_records(args.printer)])
                return 0
        except KeyError as exc:
            _print_json({"error": "PRINTER_NOT_FOUND", "message": str(exc)})
            return 1

    if args.command == "locker":
        locker = VirtualLockerSimulator(state_path=Path(settings.locker_state_path))
        try:
            if args.action == "status":
                comps = locker.list_compartments()
                _print_json(
                    {
                        "locker_bank_id": "locker_bank_demo_01",
                        "state_authority": "DIAGNOSTIC_LOCAL_CACHE (D1 is authoritative)",
                        "simulated_only": True,
                        "total": len(comps),
                        "available": sum(1 for c in comps if c.status == "AVAILABLE"),
                        "occupied": sum(1 for c in comps if c.status != "AVAILABLE"),
                        "faulted": sum(1 for c in comps if c.status == "FAULT"),
                    }
                )
                return 0
            if args.action == "list":
                _print_json([c.to_dict() for c in locker.list_compartments()])
                return 0
            if args.action == "inspect":
                _print_json(locker.inspect(args.compartment).to_dict())
                return 0
            if args.action == "open":
                _print_json(locker.open_door(args.compartment).to_dict())
                return 0
            if args.action == "close":
                _print_json(locker.close_door(args.compartment).to_dict())
                return 0
            if args.action == "fault":
                _print_json(locker.set_fault(args.compartment, args.type).to_dict())
                return 0
            if args.action == "clear-fault":
                _print_json(locker.clear_fault(args.compartment).to_dict())
                return 0
            if args.action == "events":
                _print_json(locker.events)
                return 0
        except KeyError as exc:
            _print_json({"error": "COMPARTMENT_NOT_FOUND", "message": str(exc)})
            return 1

    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
