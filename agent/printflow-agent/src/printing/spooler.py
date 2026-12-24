"""Windows Print Spooler integration and testable adapter contracts.

Known Windows / pywin32 Limitation:
    Submitting PDFs via ``win32api.ShellExecute(..., "printto", ...)`` delegates
    rendering to the OS-registered PDF handler. Consequently:
    - Arbitrary DEVMODE flags (copies, color, duplex, paper size) are NOT
      guaranteed to be honored uniformly across all PDF viewers and drivers.
    - ``ShellExecute`` does not synchronously return a Windows spooler Job ID.
      This adapter diffs ``EnumJobs`` before and after submission to correlate a
      new job when possible. If correlation is ambiguous, it marks
      ``uncertain=True`` so callers NEVER auto-retry a potentially submitted job.
    - Spooler status ``COMPLETED``/``PRINTED`` does NOT prove physical sheet
      delivery into an output compartment.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from pathlib import Path
from typing import Any

from src.printing.models import (
    PrintSettings,
    SpoolerJobInfo,
    SpoolerJobState,
    SpoolerSubmissionResult,
    utc_now_iso,
)


def map_win32_job_status(status_mask: int) -> SpoolerJobState:
    """Map a Windows ``JOB_INFO_1.Status`` bitmask to a normalized state."""
    # Standard Win32 JOB_STATUS_* constants (avoid importing win32print on non-Win hosts)
    job_status_paused = 0x00000001
    job_status_error = 0x00000002
    job_status_deleting = 0x00000004
    job_status_spooling = 0x00000008
    job_status_printing = 0x00000010
    job_status_offline = 0x00000020
    job_status_paperout = 0x00000040
    job_status_printed = 0x00000080
    job_status_deleted = 0x00000100
    job_status_blocked_devq = 0x00000200
    job_status_user_intervention = 0x00000400
    job_status_complete = 0x00001000

    if status_mask & (job_status_deleting | job_status_deleted):
        return SpoolerJobState.CANCELLED
    if status_mask & (
        job_status_error
        | job_status_offline
        | job_status_paperout
        | job_status_blocked_devq
        | job_status_user_intervention
    ):
        return SpoolerJobState.FAILED
    if status_mask & (job_status_printed | job_status_complete):
        return SpoolerJobState.COMPLETED
    if status_mask & job_status_printing:
        return SpoolerJobState.PRINTING
    if status_mask & job_status_spooling:
        return SpoolerJobState.SPOOLING
    if status_mask == 0 or (status_mask & job_status_paused):
        return SpoolerJobState.QUEUED
    return SpoolerJobState.UNKNOWN


class PrintSpoolerAdapter(ABC):
    """Contract for submitting PDFs and inspecting Windows spooler jobs."""

    @abstractmethod
    def submit_pdf(
        self,
        printer_name: str,
        pdf_path: Path,
        settings: PrintSettings,
        job_id: str,
    ) -> SpoolerSubmissionResult:
        """Submit a validated PDF document to the target printer."""

    @abstractmethod
    def get_job_status(
        self,
        printer_name: str,
        spooler_job_id: str,
    ) -> SpoolerJobInfo | None:
        """Fetch current spooler status for a specific spooler job ID."""

    @abstractmethod
    def list_jobs(self, printer_name: str) -> list[SpoolerJobInfo]:
        """List jobs currently visible in the target printer's spooler queue."""


class PyWin32SpoolerAdapter(PrintSpoolerAdapter):
    """Real Windows spooler adapter backed by pywin32 (lazy-imported)."""

    def list_jobs(self, printer_name: str) -> list[SpoolerJobInfo]:
        import win32print

        handle = None
        try:
            handle = win32print.OpenPrinter(printer_name)
            raw_jobs = win32print.EnumJobs(handle, 0, -1, 1)
            return [self._to_job_info(printer_name, raw) for raw in raw_jobs]
        except Exception:
            return []
        finally:
            if handle is not None:
                try:
                    win32print.ClosePrinter(handle)
                except Exception:
                    pass

    def get_job_status(
        self,
        printer_name: str,
        spooler_job_id: str,
    ) -> SpoolerJobInfo | None:
        import win32print

        try:
            numeric_id = int(spooler_job_id)
        except ValueError:
            return None

        handle = None
        try:
            handle = win32print.OpenPrinter(printer_name)
            raw_job = win32print.GetJob(handle, numeric_id, 1)
            return self._to_job_info(printer_name, raw_job)
        except Exception:
            return None
        finally:
            if handle is not None:
                try:
                    win32print.ClosePrinter(handle)
                except Exception:
                    pass

    def submit_pdf(
        self,
        printer_name: str,
        pdf_path: Path,
        settings: PrintSettings,
        job_id: str,
    ) -> SpoolerSubmissionResult:
        import win32api

        if not printer_name or not printer_name.strip():
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="INVALID_PRINTER",
                error_message="Printer name must be non-empty.",
            )

        existing_ids = {j.spooler_job_id for j in self.list_jobs(printer_name)}
        submitted_at = utc_now_iso()

        try:
            # ShellExecute returns >32 on success.
            # Safe note: passes resolved local path as argv parameter, never shell-eval'd.
            rc = win32api.ShellExecute(
                0,
                "printto",
                str(pdf_path.resolve()),
                f'"{printer_name}"',
                ".",
                0,
            )
        except Exception as exc:
            return SpoolerSubmissionResult(
                accepted=False,
                submitted_at=submitted_at,
                error_code="SUBMISSION_UNCERTAIN",
                error_message=f"Exception during ShellExecute printto: {exc}",
                uncertain=True,
                notes="Do not auto-retry; verify spooler queue before re-submitting.",
            )

        if rc <= 32:
            return SpoolerSubmissionResult(
                accepted=False,
                submitted_at=submitted_at,
                error_code="SPOOLER_SUBMIT_FAILED",
                error_message=f"ShellExecute printto returned error code {rc}.",
                uncertain=False,
            )

        after_jobs = self.list_jobs(printer_name)
        new_jobs = [j for j in after_jobs if j.spooler_job_id not in existing_ids]
        correlated_id = new_jobs[-1].spooler_job_id if len(new_jobs) == 1 else None
        is_uncertain = correlated_id is None

        note_parts = [
            f"Submitted via ShellExecute printto (copies={settings.copies}, "
            f"color={settings.color}, duplex={settings.duplex}, paper={settings.paper_size})."
        ]
        if is_uncertain:
            note_parts.append(
                "Spooler job ID could not be deterministically correlated; "
                "reconcile before any retry."
            )

        return SpoolerSubmissionResult(
            accepted=True,
            spooler_job_id=correlated_id,
            submitted_at=submitted_at,
            uncertain=is_uncertain,
            notes=" ".join(note_parts),
        )

    @staticmethod
    def _to_job_info(printer_name: str, raw: dict[str, Any]) -> SpoolerJobInfo:
        status_mask = int(raw.get("Status", 0))
        return SpoolerJobInfo(
            spooler_job_id=str(raw.get("JobId", "")),
            printer_name=printer_name,
            document_name=str(raw.get("pDocument", "") or ""),
            state=map_win32_job_status(status_mask),
            status_code=status_mask,
            raw_status=str(raw.get("pStatus", "") or "") or None,
            pages_printed=raw.get("PagesPrinted"),
            total_pages=raw.get("TotalPages"),
        )


class MockSpoolerAdapter(PrintSpoolerAdapter):
    """In-memory mock spooler adapter for automated tests without a printer."""

    def __init__(
        self,
        next_result: SpoolerSubmissionResult | None = None,
        raise_on_submit: Exception | None = None,
    ) -> None:
        self.next_result = next_result
        self.raise_on_submit = raise_on_submit
        self.submitted_calls: list[dict[str, object]] = []
        self._jobs: dict[tuple[str, str], SpoolerJobInfo] = {}
        self._counter = 100

    def seed_job(self, info: SpoolerJobInfo) -> None:
        self._jobs[(info.printer_name, info.spooler_job_id)] = info

    def submit_pdf(
        self,
        printer_name: str,
        pdf_path: Path,
        settings: PrintSettings,
        job_id: str,
    ) -> SpoolerSubmissionResult:
        self.submitted_calls.append(
            {
                "printer_name": printer_name,
                "pdf_path": str(pdf_path),
                "settings": settings.to_dict(),
                "job_id": job_id,
            }
        )
        if self.raise_on_submit is not None:
            raise self.raise_on_submit

        if self.next_result is not None:
            result = self.next_result
            if result.accepted and result.spooler_job_id:
                self._jobs[(printer_name, result.spooler_job_id)] = SpoolerJobInfo(
                    spooler_job_id=result.spooler_job_id,
                    printer_name=printer_name,
                    document_name=pdf_path.name,
                    state=SpoolerJobState.SUBMITTED,
                )
            return result

        self._counter += 1
        spooler_id = str(self._counter)
        self._jobs[(printer_name, spooler_id)] = SpoolerJobInfo(
            spooler_job_id=spooler_id,
            printer_name=printer_name,
            document_name=pdf_path.name,
            state=SpoolerJobState.SUBMITTED,
        )
        return SpoolerSubmissionResult(
            accepted=True,
            spooler_job_id=spooler_id,
            submitted_at=utc_now_iso(),
            notes="Mock spooler submission accepted.",
        )

    def get_job_status(
        self,
        printer_name: str,
        spooler_job_id: str,
    ) -> SpoolerJobInfo | None:
        return self._jobs.get((printer_name, spooler_job_id))

    def list_jobs(self, printer_name: str) -> list[SpoolerJobInfo]:
        return [info for (p, _), info in self._jobs.items() if p == printer_name]
