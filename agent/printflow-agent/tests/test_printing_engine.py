"""Automated tests for M1.4 / M1.6 LocalPrintingEngine with mocked spooler."""

from __future__ import annotations

from pathlib import Path

from pypdf import PdfWriter

from src.printing.engine import LocalPrintingEngine
from src.printing.models import (
    PrinterStatus,
    PrintSettings,
    SpoolerJobInfo,
    SpoolerJobState,
    SpoolerSubmissionResult,
)
from src.printing.spooler import MockSpoolerAdapter
from src.printing.win32_discovery import (
    PrinterDiscoveryService,
    RawPrinterCapabilities,
    WindowsPrinterApi,
)
from src.queue.ledger import JobState, SQLiteJobLedger


class SinglePrinterApi(WindowsPrinterApi):
    def enum_printer_names(self) -> list[str]:
        return ["Mock Laser"]

    def get_default_printer_name(self) -> str | None:
        return "Mock Laser"

    def get_printer_status(self, printer_name: str) -> tuple[PrinterStatus, bool]:
        return (PrinterStatus.ONLINE, True)

    def get_capabilities(self, printer_name: str) -> RawPrinterCapabilities:
        return RawPrinterCapabilities(
            supports_color=True,
            supports_duplex=True,
            supported_paper_sizes=("A4", "LETTER"),
        )


def _make_pdf(tmp_path: Path, name: str = "sample.pdf") -> Path:
    path = tmp_path / name
    writer = PdfWriter()
    writer.add_blank_page(width=595, height=842)
    with path.open("wb") as handle:
        writer.write(handle)
    return path


def _make_engine(tmp_path: Path, spooler: MockSpoolerAdapter) -> LocalPrintingEngine:
    ledger = SQLiteJobLedger(tmp_path / "engine.db")
    ledger.initialize()
    return LocalPrintingEngine(
        ledger=ledger,
        discovery=PrinterDiscoveryService(api=SinglePrinterApi()),
        spooler=spooler,
    )


def test_successful_submission_and_no_duplicate_retry(tmp_path: Path) -> None:
    pdf = _make_pdf(tmp_path)
    spooler = MockSpoolerAdapter()
    engine = _make_engine(tmp_path, spooler)

    first = engine.submit_pdf(pdf, idempotency_key="order-001")
    assert first.ok is True
    assert first.status == "SUBMITTED"
    assert first.job is not None
    assert first.job.spooler_job_id == "101"
    assert len(spooler.submitted_calls) == 1

    # Duplicate idempotency key must NOT submit again
    second = engine.submit_pdf(pdf, idempotency_key="order-001")
    assert second.ok is False
    assert second.status == "DUPLICATE_REJECTED"
    assert second.error_code == "DUPLICATE_IDEMPOTENCY_KEY"
    assert len(spooler.submitted_calls) == 1


def test_submission_failure_marks_failed(tmp_path: Path) -> None:
    pdf = _make_pdf(tmp_path)
    spooler = MockSpoolerAdapter(
        next_result=SpoolerSubmissionResult(
            accepted=False,
            error_code="SPOOLER_SUBMIT_FAILED",
            error_message="Spooler rejected document.",
        )
    )
    engine = _make_engine(tmp_path, spooler)

    outcome = engine.submit_pdf(pdf, idempotency_key="order-fail")
    assert outcome.ok is False
    assert outcome.status == "FAILED"
    assert outcome.job is not None
    assert outcome.job.state == JobState.FAILED


def test_cancelled_spooler_status_refresh(tmp_path: Path) -> None:
    pdf = _make_pdf(tmp_path)
    spooler = MockSpoolerAdapter()
    engine = _make_engine(tmp_path, spooler)

    outcome = engine.submit_pdf(pdf, idempotency_key="order-cancel")
    assert outcome.job is not None
    spooler_id = outcome.job.spooler_job_id
    assert spooler_id is not None

    spooler.seed_job(
        SpoolerJobInfo(
            spooler_job_id=spooler_id,
            printer_name="Mock Laser",
            document_name="sample.pdf",
            state=SpoolerJobState.CANCELLED,
        )
    )
    updated, info = engine.refresh_job_status(outcome.job.job_id)
    assert updated is not None
    assert updated.state == JobState.CANCELLED
    assert info is not None
    assert info.state == SpoolerJobState.CANCELLED


def test_uncertain_outcome_after_simulated_crash_marks_unknown(tmp_path: Path) -> None:
    pdf = _make_pdf(tmp_path)
    spooler = MockSpoolerAdapter(raise_on_submit=RuntimeError("Simulated power loss"))
    engine = _make_engine(tmp_path, spooler)

    outcome = engine.submit_pdf(pdf, idempotency_key="order-crash")
    assert outcome.ok is False
    assert outcome.status == "UNKNOWN"
    assert outcome.job is not None
    assert outcome.job.state == JobState.UNKNOWN
    assert len(spooler.submitted_calls) == 1

    # Re-sending with same key MUST NOT auto-retry
    retry = engine.submit_pdf(pdf, idempotency_key="order-crash")
    assert retry.ok is False
    assert retry.status == "DUPLICATE_REJECTED"
    assert len(spooler.submitted_calls) == 1


def test_dry_run_validates_without_touching_spooler_or_ledger(tmp_path: Path) -> None:
    pdf = _make_pdf(tmp_path)
    spooler = MockSpoolerAdapter()
    engine = _make_engine(tmp_path, spooler)

    outcome = engine.submit_pdf(
        pdf,
        settings=PrintSettings(copies=2, color=False, duplex=True, paper_size="A4"),
        dry_run=True,
    )
    assert outcome.ok is True
    assert outcome.dry_run is True
    assert outcome.status == "DRY_RUN_READY"
    assert len(spooler.submitted_calls) == 0
    assert engine.ledger.list_jobs() == []
