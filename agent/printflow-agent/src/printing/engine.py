"""Local Windows printing engine orchestrating validation, selection, ledger, and spooler.

Safety & Reliability Principles:
- Never claims exactly-once physical printing.
- Checks idempotency keys before submitting to prevent duplicate prints.
- Marks ambiguous or post-submit exception outcomes as ``UNKNOWN`` instead of
  auto-retrying.
- Supports ``dry_run=True`` to validate PDF, printer, and settings without
  touching the Windows Print Spooler or writing a submitted job.
"""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass
from pathlib import Path

from src.conversion.pdf_validator import PdfInspectionResult, PdfValidator
from src.printing.models import (
    DiscoveredPrinter,
    PrintSettings,
    SpoolerJobInfo,
    SpoolerJobState,
    utc_now_iso,
)
from src.printing.selector import PrinterSelectionError, PrinterSelector
from src.printing.spooler import PrintSpoolerAdapter, PyWin32SpoolerAdapter
from src.printing.win32_discovery import PrinterDiscoveryService
from src.queue.ledger import (
    DuplicateIdempotencyKeyError,
    InvalidStateTransitionError,
    JobState,
    LedgerRecord,
    SQLiteJobLedger,
)

LOGGER = logging.getLogger("printflow.agent.engine")


@dataclass(frozen=True, slots=True)
class PrintSubmissionOutcome:
    """Structured outcome returned by ``LocalPrintingEngine.submit_pdf()``."""

    ok: bool
    dry_run: bool
    status: str
    job: LedgerRecord | None = None
    printer: DiscoveredPrinter | None = None
    inspection: PdfInspectionResult | None = None
    error_code: str | None = None
    error_message: str | None = None
    notes: str | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "ok": self.ok,
            "dry_run": self.dry_run,
            "status": self.status,
            "job": self.job.to_dict() if self.job else None,
            "printer": self.printer.to_dict() if self.printer else None,
            "inspection": self.inspection.to_dict() if self.inspection else None,
            "error_code": self.error_code,
            "error_message": self.error_message,
            "notes": self.notes,
        }


def _make_job_id() -> str:
    return f"job_{uuid.uuid4().hex[:16]}"


class LocalPrintingEngine:
    """Coordinates M1 local printing workflows cleanly via injected services."""

    def __init__(
        self,
        *,
        ledger: SQLiteJobLedger,
        discovery: PrinterDiscoveryService | None = None,
        selector: PrinterSelector | None = None,
        validator: PdfValidator | None = None,
        spooler: PrintSpoolerAdapter | None = None,
        default_printer_name: str | None = None,
    ) -> None:
        self.ledger = ledger
        self.discovery = discovery if discovery is not None else PrinterDiscoveryService()
        self.selector = selector if selector is not None else PrinterSelector()
        self.validator = validator if validator is not None else PdfValidator()
        self.spooler = spooler if spooler is not None else PyWin32SpoolerAdapter()
        self.default_printer_name = default_printer_name

    def submit_pdf(
        self,
        pdf_path: str | Path,
        *,
        settings: PrintSettings | None = None,
        printer_name: str | None = None,
        idempotency_key: str | None = None,
        dry_run: bool = False,
    ) -> PrintSubmissionOutcome:
        """Validate, select printer, persist ledger state, and optionally spool."""
        effective_settings = settings if settings is not None else PrintSettings()
        inspection = self.validator.inspect(pdf_path)

        if not inspection.is_valid or inspection.sha256 is None:
            return PrintSubmissionOutcome(
                ok=False,
                dry_run=dry_run,
                status="VALIDATION_FAILED",
                inspection=inspection,
                error_code=inspection.error_code or "INVALID_PDF",
                error_message=inspection.error_message or "PDF validation failed.",
            )

        requested_printer = printer_name or self.default_printer_name
        printers = self.discovery.list_printers()
        try:
            selected_printer = self.selector.select(
                printers,
                effective_settings,
                explicit_printer_name=requested_printer,
            )
        except PrinterSelectionError as exc:
            return PrintSubmissionOutcome(
                ok=False,
                dry_run=dry_run,
                status="PRINTER_SELECTION_FAILED",
                inspection=inspection,
                error_code=exc.code,
                error_message=exc.message,
            )

        if dry_run:
            return PrintSubmissionOutcome(
                ok=True,
                dry_run=True,
                status="DRY_RUN_READY",
                printer=selected_printer,
                inspection=inspection,
                notes="Dry run passed; nothing was sent to the Windows Print Spooler.",
            )

        effective_key = (
            idempotency_key.strip()
            if idempotency_key and idempotency_key.strip()
            else f"local:{uuid.uuid4().hex}"
        )

        # Reject duplicate idempotency keys before touching the spooler.
        existing = self.ledger.get_job_by_idempotency_key(effective_key)
        if existing is not None:
            return PrintSubmissionOutcome(
                ok=False,
                dry_run=False,
                status="DUPLICATE_REJECTED",
                job=existing,
                printer=selected_printer,
                inspection=inspection,
                error_code="DUPLICATE_IDEMPOTENCY_KEY",
                error_message=(
                    f"A job with idempotency key '{effective_key}' already exists "
                    f"(job_id={existing.job_id}, state={existing.state.value})."
                ),
            )

        job_id = _make_job_id()
        safe_doc_ref = Path(inspection.path).name

        try:
            job = self.ledger.create_job(
                job_id=job_id,
                idempotency_key=effective_key,
                document_ref=safe_doc_ref,
                document_sha256=inspection.sha256,
                page_count=inspection.page_count,
                printer_name=selected_printer.name,
                settings=effective_settings,
                initial_state=JobState.VALIDATING,
            )
        except DuplicateIdempotencyKeyError as exc:
            existing = self.ledger.get_job(exc.existing_job_id)
            return PrintSubmissionOutcome(
                ok=False,
                dry_run=False,
                status="DUPLICATE_REJECTED",
                job=existing,
                printer=selected_printer,
                inspection=inspection,
                error_code="DUPLICATE_IDEMPOTENCY_KEY",
                error_message=str(exc),
            )

        job = self.ledger.transition_state(
            job.job_id, from_state=JobState.VALIDATING, to_state=JobState.QUEUED
        )
        job = self.ledger.transition_state(
            job.job_id,
            from_state=JobState.QUEUED,
            to_state=JobState.SUBMITTING,
            increment_attempt=True,
        )

        try:
            result = self.spooler.submit_pdf(
                selected_printer.name,
                Path(inspection.path),
                effective_settings,
                job.job_id,
            )
        except Exception as exc:
            # Crash/exception during submission => NEVER auto-retry; mark UNKNOWN.
            job = self.ledger.transition_state(
                job.job_id,
                from_state=JobState.SUBMITTING,
                to_state=JobState.UNKNOWN,
                failure_code="SUBMISSION_EXCEPTION",
                failure_message=(
                    f"Unexpected error during spooler submission: {exc}. "
                    "Do not auto-retry without verifying spooler outcome."
                ),
            )
            LOGGER.error(
                "Print submission outcome uncertain; marked UNKNOWN.",
                extra={"job_id": job.job_id, "printer": selected_printer.name},
            )
            return PrintSubmissionOutcome(
                ok=False,
                dry_run=False,
                status=job.state.value,
                job=job,
                printer=selected_printer,
                inspection=inspection,
                error_code="SUBMISSION_EXCEPTION",
                error_message=job.failure_message,
            )

        if not result.accepted and result.uncertain:
            job = self.ledger.transition_state(
                job.job_id,
                from_state=JobState.SUBMITTING,
                to_state=JobState.UNKNOWN,
                submitted_at=result.submitted_at,
                failure_code=result.error_code or "SUBMISSION_UNCERTAIN",
                failure_message=result.error_message,
            )
            return PrintSubmissionOutcome(
                ok=False,
                dry_run=False,
                status=job.state.value,
                job=job,
                printer=selected_printer,
                inspection=inspection,
                error_code=result.error_code or "SUBMISSION_UNCERTAIN",
                error_message=result.error_message,
                notes=result.notes,
            )

        if not result.accepted:
            job = self.ledger.transition_state(
                job.job_id,
                from_state=JobState.SUBMITTING,
                to_state=JobState.FAILED,
                failure_code=result.error_code or "SUBMIT_FAILED",
                failure_message=result.error_message,
            )
            return PrintSubmissionOutcome(
                ok=False,
                dry_run=False,
                status=job.state.value,
                job=job,
                printer=selected_printer,
                inspection=inspection,
                error_code=result.error_code or "SUBMIT_FAILED",
                error_message=result.error_message,
            )

        if result.uncertain and not result.spooler_job_id:
            job = self.ledger.transition_state(
                job.job_id,
                from_state=JobState.SUBMITTING,
                to_state=JobState.UNKNOWN,
                submitted_at=result.submitted_at or utc_now_iso(),
                failure_code="SPOOLER_ID_UNCORRELATED",
                failure_message=(
                    "Submission returned success but spooler job ID could not be "
                    "deterministically correlated. Reconcile before retrying."
                ),
            )
            return PrintSubmissionOutcome(
                ok=True,
                dry_run=False,
                status=job.state.value,
                job=job,
                printer=selected_printer,
                inspection=inspection,
                notes=result.notes,
            )

        job = self.ledger.transition_state(
            job.job_id,
            from_state=JobState.SUBMITTING,
            to_state=JobState.SUBMITTED,
            spooler_job_id=result.spooler_job_id,
            submitted_at=result.submitted_at or utc_now_iso(),
        )
        return PrintSubmissionOutcome(
            ok=True,
            dry_run=False,
            status=job.state.value,
            job=job,
            printer=selected_printer,
            inspection=inspection,
            notes=result.notes,
        )

    def refresh_job_status(self, job_id: str) -> tuple[LedgerRecord | None, SpoolerJobInfo | None]:
        """Poll the Windows spooler for an active job and update ledger state if changed."""
        job = self.ledger.get_job(job_id)
        if job is None or not job.spooler_job_id:
            return (job, None)

        if job.state not in {JobState.SUBMITTED, JobState.SPOOLING}:
            return (job, None)

        spooler_info = self.spooler.get_job_status(job.printer_name, job.spooler_job_id)
        if spooler_info is None:
            return (job, None)

        target_state: JobState | None = None
        if spooler_info.state == SpoolerJobState.SPOOLING:
            target_state = JobState.SPOOLING
        elif spooler_info.state == SpoolerJobState.COMPLETED:
            target_state = JobState.COMPLETED
        elif spooler_info.state == SpoolerJobState.FAILED:
            target_state = JobState.FAILED
        elif spooler_info.state == SpoolerJobState.CANCELLED:
            target_state = JobState.CANCELLED

        if target_state is None or target_state == job.state:
            return (job, spooler_info)

        try:
            updated = self.ledger.transition_state(
                job.job_id,
                from_state=job.state,
                to_state=target_state,
                completed_at=utc_now_iso() if target_state == JobState.COMPLETED else None,
            )
            return (updated, spooler_info)
        except InvalidStateTransitionError:
            return (job, spooler_info)
