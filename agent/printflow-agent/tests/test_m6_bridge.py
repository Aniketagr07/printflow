"""Tests for M6 automatic document processing orchestration in AgentJobOrchestrator."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path
from unittest.mock import MagicMock

from pypdf import PdfWriter

from src.cloud.agent_client import ClaimedProcessingJob
from src.cloud.orchestrator import AgentJobOrchestrator
from src.printing.engine import LocalPrintingEngine
from src.printing.spooler import MockSpoolerAdapter
from src.queue.ledger import SQLiteJobLedger


def _make_pdf(tmp_path: Path, pages: int = 3) -> tuple[Path, str]:
    path = tmp_path / "auto_doc.pdf"
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=595, height=842)
    with path.open("wb") as handle:
        writer.write(handle)
    return path, sha256(path.read_bytes()).hexdigest()


def test_process_one_document_validates_and_submits_result(tmp_path: Path) -> None:
    pdf_path, digest = _make_pdf(tmp_path, pages=3)
    dl_copy = tmp_path / "proc_dl.pdf"
    dl_copy.write_bytes(pdf_path.read_bytes())

    ledger = SQLiteJobLedger(tmp_path / "m6.db")
    ledger.initialize()
    engine = LocalPrintingEngine(ledger=ledger, spooler=MockSpoolerAdapter())

    proc_job = ClaimedProcessingJob(
        processing_job_id="dproc_001",
        document_id="doc_001",
        shop_id="shop_demo",
        document_sha256=digest,
        attempt_count=1,
        lease_token="pflse_proc",
        download_path="/api/v1/agent/documents/doc_001/download",
        lease_expires_at="2099-01-01T00:00:00+00:00",
    )

    client = MagicMock()
    client.claim_processing_job.return_value = proc_job
    client.download_processing_document.return_value = dl_copy
    client.poll.return_value = None

    orch = AgentJobOrchestrator(client=client, engine=engine, temp_dir=tmp_path)
    res = orch.process_one_document()

    assert res is not None
    assert res.final_status == "VALIDATED"
    assert not dl_copy.exists()  # cleaned up securely
    client.submit_processing_result.assert_called_once()
    submitted_payload = client.submit_processing_result.call_args.args[1]
    assert submitted_payload["status"] == "VALIDATED"
    assert submitted_payload["pageCount"] == 3
    assert submitted_payload["documentSha256"] == digest
