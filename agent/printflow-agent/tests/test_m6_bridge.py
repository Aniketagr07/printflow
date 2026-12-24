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


def _make_proc_job(job_id: str, doc_id: str, digest: str) -> ClaimedProcessingJob:
    return ClaimedProcessingJob(
        processing_job_id=job_id,
        document_id=doc_id,
        shop_id="shop_demo",
        document_sha256=digest,
        attempt_count=1,
        lease_token=f"pflse_{job_id}",
        download_path=f"/api/v1/agent/documents/{doc_id}/download",
        lease_expires_at="2099-01-01T00:00:00+00:00",
    )


def test_run_once_processes_two_consecutive_documents_independently(tmp_path: Path) -> None:
    pdf1, digest1 = _make_pdf(tmp_path / "j1" if False else tmp_path, pages=2)
    copy1 = tmp_path / "dl_1.pdf"
    copy1.write_bytes(pdf1.read_bytes())

    dir2 = tmp_path / "sub2"
    dir2.mkdir()
    pdf2, digest2 = _make_pdf(dir2, pages=5)
    copy2 = tmp_path / "dl_2.pdf"
    copy2.write_bytes(pdf2.read_bytes())

    ledger = SQLiteJobLedger(tmp_path / "m6_two.db")
    ledger.initialize()
    engine = LocalPrintingEngine(ledger=ledger, spooler=MockSpoolerAdapter())

    client = MagicMock()
    client.claim_processing_job.side_effect = [
        _make_proc_job("dproc_1", "doc_1", digest1),
        _make_proc_job("dproc_2", "doc_2", digest2),
    ]
    client.download_processing_document.side_effect = [copy1, copy2]
    client.poll.return_value = None

    orch = AgentJobOrchestrator(client=client, engine=engine, temp_dir=tmp_path)
    r1 = orch.run_once()
    r2 = orch.run_once()

    assert r1.final_status == "IDLE"  # print poll idle after doc 1
    assert r2.final_status == "IDLE"  # print poll idle after doc 2
    assert not copy1.exists()
    assert not copy2.exists()
    assert client.submit_processing_result.call_count == 2

    payload1 = client.submit_processing_result.call_args_list[0].args[1]
    payload2 = client.submit_processing_result.call_args_list[1].args[1]
    assert payload1["status"] == "VALIDATED"
    assert payload1["pageCount"] == 2
    assert payload1["documentSha256"] == digest1
    assert payload2["status"] == "VALIDATED"
    assert payload2["pageCount"] == 5
    assert payload2["documentSha256"] == digest2


def test_failed_document_does_not_block_subsequent_processing(tmp_path: Path) -> None:
    pdf2, digest2 = _make_pdf(tmp_path, pages=4)
    copy2 = tmp_path / "dl_ok.pdf"
    copy2.write_bytes(pdf2.read_bytes())

    ledger = SQLiteJobLedger(tmp_path / "m6_fail.db")
    ledger.initialize()
    engine = LocalPrintingEngine(ledger=ledger, spooler=MockSpoolerAdapter())

    client = MagicMock()
    client.claim_processing_job.side_effect = [
        _make_proc_job("dproc_bad", "doc_bad", "0" * 64),
        _make_proc_job("dproc_ok", "doc_ok", digest2),
    ]
    client.download_processing_document.side_effect = [
        RuntimeError("network hiccup"),
        copy2,
    ]
    client.poll.return_value = None

    orch = AgentJobOrchestrator(client=client, engine=engine, temp_dir=tmp_path)
    orch.run_once()
    orch.run_once()

    assert client.submit_processing_result.call_count == 2
    first = client.submit_processing_result.call_args_list[0].args[1]
    second = client.submit_processing_result.call_args_list[1].args[1]
    assert first["status"] == "PROCESSING_FAILED"
    assert first["errorCode"] == "PROCESSOR_EXCEPTION"
    assert second["status"] == "VALIDATED"
    assert second["pageCount"] == 4
    assert second["documentSha256"] == digest2
    assert not copy2.exists()


def test_run_once_processes_document_and_polls_print_job_in_same_cycle(tmp_path: Path) -> None:
    pdf1, digest1 = _make_pdf(tmp_path, pages=2)
    copy1 = tmp_path / "dl_same.pdf"
    copy1.write_bytes(pdf1.read_bytes())

    ledger = SQLiteJobLedger(tmp_path / "m6_same.db")
    ledger.initialize()
    engine = LocalPrintingEngine(ledger=ledger, spooler=MockSpoolerAdapter())

    client = MagicMock()
    client.claim_processing_job.return_value = _make_proc_job("dproc_same", "doc_same", digest1)
    client.download_processing_document.return_value = copy1
    client.poll.return_value = None

    orch = AgentJobOrchestrator(client=client, engine=engine, temp_dir=tmp_path)
    result = orch.run_once()

    assert result.polled is True
    assert result.final_status == "IDLE"
    client.claim_processing_job.assert_called_once()
    client.poll.assert_called_once()
    client.submit_processing_result.assert_called_once()
    payload = client.submit_processing_result.call_args.args[1]
    assert payload["status"] == "VALIDATED"
    assert payload["pageCount"] == 2

