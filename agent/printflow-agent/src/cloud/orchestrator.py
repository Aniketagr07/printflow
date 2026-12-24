"""M4 Agent job orchestrator bridging the authenticated cloud API to M1 LocalPrintingEngine."""

from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from src.cloud.agent_client import AgentClientError, AuthenticatedAgentClient
from src.conversion.processor import DocumentProcessor, LocalPdfDocumentProcessor
from src.printing.engine import LocalPrintingEngine
from src.printing.models import PrintSettings
from src.storage.local_cache import LocalDocumentCache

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
        processor: DocumentProcessor | None = None,
        max_download_bytes: int = 5 * 1024 * 1024,
        temp_dir: Path | None = None,
        document_cache: LocalDocumentCache | None = None,
    ) -> None:
        self.client = client
        self.engine = engine
        self.processor = processor if processor is not None else LocalPdfDocumentProcessor()
        self.max_download_bytes = max_download_bytes
        self.temp_dir = temp_dir
        self.document_cache = document_cache

    def process_one_document(self) -> OrchestrationResult | None:
        """Claim and validate one pending document using M3 LocalPdfDocumentProcessor."""
        proc_job = self.client.claim_processing_job()
        if proc_job is None:
            return None

        temp_pdf: Path | None = None
        try:
            temp_pdf = self.client.download_processing_document(
                proc_job,
                max_bytes=self.max_download_bytes,
                dest_dir=self.temp_dir,
            )
            result = self.processor.process_document(
                proc_job.document_id,
                temp_pdf,
                expected_sha256=proc_job.document_sha256,
            )
            if result.status == "VALIDATED" and self.document_cache is not None:
                self.document_cache.put_file(
                    proc_job.document_id,
                    temp_pdf,
                    expected_sha256=proc_job.document_sha256,
                    state="VALIDATED",
                )
            self.client.submit_processing_result(
                proc_job,
                {
                    "documentSha256": result.document_sha256 or proc_job.document_sha256,
                    "status": result.status,
                    "processorName": result.processor_name,
                    "pageCount": result.page_count,
                    "pageDimensions": [d.to_dict() for d in result.page_dimensions],
                    "isEncrypted": result.is_encrypted,
                    "errorCode": result.error_code,
                    "errorMessage": result.error_message,
                },
            )
            return OrchestrationResult(
                polled=True,
                job_id=proc_job.processing_job_id,
                final_status=result.status,
                error=result.error_message,
            )
        except AgentClientError as exc:
            if exc.status_code == 409 and exc.code == "STORAGE_TRANSIENT_MISS":
                LOGGER.warning(
                    "KV staging object not yet visible; leaving job retryable.",
                    extra={"processing_job_id": proc_job.processing_job_id},
                )
                return OrchestrationResult(
                    polled=True,
                    job_id=proc_job.processing_job_id,
                    final_status="RETRY_TRANSIENT",
                    error=exc.message,
                )
            LOGGER.error(
                "Document processing client error.",
                extra={"processing_job_id": proc_job.processing_job_id, "code": exc.code},
            )
            try:
                self.client.submit_processing_result(
                    proc_job,
                    {
                        "documentSha256": proc_job.document_sha256,
                        "status": "PROCESSING_FAILED",
                        "processorName": "local-pypdf-validator-v1",
                        "errorCode": exc.code[:64],
                        "errorMessage": exc.message[:500],
                    },
                )
            except Exception:
                pass
            return OrchestrationResult(
                polled=True,
                job_id=proc_job.processing_job_id,
                final_status="PROCESSING_FAILED",
                error=exc.message,
            )
        except Exception as exc:
            LOGGER.error(
                "Document processing failed safely.",
                extra={"processing_job_id": proc_job.processing_job_id, "error": str(exc)},
            )
            try:
                self.client.submit_processing_result(
                    proc_job,
                    {
                        "documentSha256": proc_job.document_sha256,
                        "status": "PROCESSING_FAILED",
                        "processorName": "local-pypdf-validator-v1",
                        "errorCode": "PROCESSOR_EXCEPTION",
                        "errorMessage": str(exc)[:500],
                    },
                )
            except Exception:
                pass
            return OrchestrationResult(
                polled=True,
                job_id=proc_job.processing_job_id,
                final_status="PROCESSING_FAILED",
                error=str(exc),
            )
        finally:
            if temp_pdf is not None:
                try:
                    temp_pdf.unlink(missing_ok=True)
                except OSError:
                    pass

    def run_once(self) -> OrchestrationResult:
        """Process at most one pending document, then poll and run one print job."""
        self.process_one_document()
        job = self.client.poll()
        if job is None:
            return OrchestrationResult(polled=True, job_id=None, final_status="IDLE")

        temp_pdf: Path | None = None
        pdf_to_print: Path | None = None
        try:
            self.client.acknowledge(job.job_id, job.lease_token)
            self.client.report_progress(job.job_id, job.lease_token, "DOWNLOADING")

            cached_pdf = (
                self.document_cache.get_verified(job.document_id, job.document_sha256)
                if self.document_cache is not None
                else None
            )
            if cached_pdf is not None:
                pdf_to_print = cached_pdf
                if self.document_cache is not None:
                    self.document_cache.mark_state(job.document_id, "PRINTING")
            else:
                try:
                    temp_pdf = self.client.download_document(
                        job,
                        max_bytes=self.max_download_bytes,
                        dest_dir=self.temp_dir,
                    )
                except AgentClientError as dl_exc:
                    if dl_exc.code in {
                        "STORAGE_TRANSIENT_MISS",
                        "OBJECT_NOT_FOUND",
                        "DOCUMENT_DELETED",
                    }:
                        self.client.report_fail(
                            job.job_id,
                            job.lease_token,
                            status="FAILED",
                            error_code="DOCUMENT_REUPLOAD_REQUIRED",
                            error_message="Cached and staged document unavailable; student must re-upload.",
                        )
                        return OrchestrationResult(
                            polled=True,
                            job_id=job.job_id,
                            final_status="FAILED",
                            error=dl_exc.message,
                        )
                    raise
                pdf_to_print = temp_pdf
                if self.document_cache is not None:
                    self.document_cache.put_file(
                        job.document_id,
                        temp_pdf,
                        expected_sha256=job.document_sha256,
                        state="PRINTING",
                    )

            self.client.report_progress(job.job_id, job.lease_token, "VALIDATING")
            settings = self._build_settings_from_immutable_snapshot(job.print_settings)

            self.client.report_progress(job.job_id, job.lease_token, "SUBMITTING")
            outcome = self.engine.submit_pdf(
                pdf_to_print,
                settings=settings,
                idempotency_key=f"order:{job.order_id}",
            )

            if outcome.status == "DUPLICATE_REJECTED":
                if self.document_cache is not None:
                    self.document_cache.mark_state(job.document_id, "RECONCILIATION_REQUIRED")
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
                if self.document_cache is not None:
                    self.document_cache.mark_state(job.document_id, "UNKNOWN")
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
                if self.document_cache is not None:
                    self.document_cache.mark_state(job.document_id, "TERMINAL")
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
            if self.document_cache is not None:
                self.document_cache.mark_state(job.document_id, "TERMINAL")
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
