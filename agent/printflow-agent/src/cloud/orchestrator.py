"""M4 Agent job orchestrator bridging the authenticated cloud API to M1 LocalPrintingEngine."""

from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from src.cloud.agent_client import AuthenticatedAgentClient, LeasedJob
from src.printing.engine import LocalPrintingEngine
from src.printing.models import PrintSettings

LOGGER = logging.getLogger("printflow.agent.orchestrator")


@dataclass(frozen=True, slots=True)
class OrchestrationResult:
    """Outcome of processing a single poll cycle."""

    polled: bool
    job_id: str | None = None
    final_status: str | None = None
    error: str | None = None


class AgentJobOrchestrator:
    """Coordinates poll -> ack -> download -> validate -> print -> report lifecycle."""

    def __init__(
        self,
        *,
        client: AuthenticatedAgentClient,
        engine: LocalPrintingEngine,
        max_download_bytes: int = 25 * 1024 * 1024,
        temp_dir: Path | None = None,
    ) -> None:
        self.client = client
        self.engine = engine
        self.max_download_bytes = max_download_bytes
        self.temp_dir = temp_dir

    def run_once(self) -> OrchestrationResult:
        """Poll once and safely process at most one leased print job."""
        job = self.client.poll()
        if job is None:
            return OrchestrationResult(polled=True, job_id=None, final_status="IDLE")

        temp_pdf: Path | None = None
        try:
            self.client.acknowledge(job.job_id, job.lease_token)
            self.client.report_progress(job.job_id, job.lease_token, "DOWNLOADING")

            temp_pdf = self.client.download_document(
                job,
                max_bytes=self.max_download_bytes,
                dest_dir=self.temp_dir,
            )

            self.client.report_progress(job.job_id, job.lease_token, "VALIDATING")
            settings = self._build_settings_from_immutable_snapshot(job.print_settings)

            self.client.report_progress(job.job_id, job.lease_token, "SUBMITTING")
            outcome = self.engine.submit_pdf(
                temp_pdf,
                settings=settings,
                idempotency_key=f"order:{job.order_id}",
            )

            if outcome.status == "DUPLICATE_REJECTED":
                # Local ledger already saw this order => NEVER auto-retry; escalate safely.
                self.client.report_fail(
                    job.job_id,
                    job.lease_token,
                    status="RECONCILIATION_REQUIRED",
                    error_code="DUPLICATE_LOCAL_LEDGER",
                    error_message="Local ledger already contains this order; manual check required.",
                )
                return OrchestrationResult(
                    polled=True,
                    job_id=job.job_id,
                    final_status="RECONCILIATION_REQUIRED",
                )

            if outcome.status == "UNKNOWN":
                self.client.report_fail(
                    job.job_id,
                    job.lease_token,
                    status="UNKNOWN",
                    error_code=outcome.error_code or "SPOOLER_UNCERTAIN",
                    error_message=outcome.error_message or "Spooler outcome uncertain; do not retry.",
                )
                return OrchestrationResult(
                    polled=True,
                    job_id=job.job_id,
                    final_status="UNKNOWN",
                    error=outcome.error_message,
                )

            if not outcome.ok:
                self.client.report_fail(
                    job.job_id,
                    job.lease_token,
                    status="FAILED",
                    error_code=outcome.error_code or "PRINT_FAILED",
                    error_message=outcome.error_message or "Print job submission failed.",
                )
                return OrchestrationResult(
                    polled=True,
                    job_id=job.job_id,
                    final_status="FAILED",
                    error=outcome.error_message,
                )

            spooler_job_id = outcome.job.spooler_job_id if outcome.job else None
            self.client.report_progress(
                job.job_id,
                job.lease_token,
                "SUBMITTED",
                spooler_job_id=spooler_job_id,
            )
            self.client.report_complete(
                job.job_id,
                job.lease_token,
                spooler_job_id=spooler_job_id,
            )
            return OrchestrationResult(
                polled=True,
                job_id=job.job_id,
                final_status="COMPLETED",
            )
        except Exception as exc:
            LOGGER.error(
                "Error while processing leased job; marking UNKNOWN to prevent auto-retry.",
                extra={"job_id": job.job_id, "error": str(exc)},
            )
            try:
                self.client.report_fail(
                    job.job_id,
                    job.lease_token,
                    status="UNKNOWN",
                    error_code="AGENT_EXCEPTION",
                    error_message=f"Agent error during job execution: {exc}",
                )
            except Exception:
                pass
            return OrchestrationResult(
                polled=True,
                job_id=job.job_id,
                final_status="UNKNOWN",
                error=str(exc),
            )
        finally:
            if temp_pdf is not None:
                try:
                    temp_pdf.unlink(missing_ok=True)
                except OSError:
                    pass

    def run_loop(
        self,
        *,
        poll_interval_seconds: float = 5.0,
        stop_event: threading.Event | None = None,
        max_cycles: int | None = None,
    ) -> int:
        """Continuously poll until ``stop_event`` is set or ``max_cycles`` reached."""
        event = stop_event if stop_event is not None else threading.Event()
        cycles = 0
        while not event.is_set():
            self.run_once()
            cycles += 1
            if max_cycles is not None and cycles >= max_cycles:
                break
            event.wait(timeout=max(0.1, poll_interval_seconds))
        return cycles

    @staticmethod
    def _build_settings_from_immutable_snapshot(raw: dict[str, Any]) -> PrintSettings:
        return PrintSettings(
            copies=int(raw.get("copies", 1)),
            color=str(raw.get("colorMode", "bw")).lower() == "color",
            duplex=bool(raw.get("duplex", False)),
            paper_size=str(raw.get("paperSize", "A4")).upper(),
        )
