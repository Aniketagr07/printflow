"""Tests for M6.2 persistent local document cache, KV retries, and cleanup safety."""

from __future__ import annotations

import errno
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from pypdf import PdfWriter

from src.cloud.agent_client import AgentClientError, ClaimedProcessingJob, LeasedJob
from src.cloud.orchestrator import AgentJobOrchestrator
from src.printing.engine import LocalPrintingEngine
from src.printing.spooler import MockSpoolerAdapter
from src.queue.ledger import SQLiteJobLedger
from src.storage.local_cache import CacheError, LocalDocumentCache


def _make_pdf(path: Path, pages: int = 2) -> tuple[bytes, str]:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=595, height=842)
    with path.open("wb") as handle:
        writer.write(handle)
    raw = path.read_bytes()
    return raw, sha256(raw).hexdigest()


def test_cache_persists_across_agent_restart_and_verifies_hash(tmp_path: Path) -> None:
    pdf_bytes, digest = _make_pdf(tmp_path / "src.pdf", pages=2)
    cache_dir = tmp_path / "cache"

    cache1 = LocalDocumentCache(cache_dir, apply_acls=False)
    cache1.put_bytes("doc_persist_01", pdf_bytes, expected_sha256=digest, state="VALIDATED")

    # Simulate agent restart with a brand new cache instance
    cache2 = LocalDocumentCache(cache_dir, apply_acls=False)
    verified = cache2.get_verified("doc_persist_01", digest)
    assert verified is not None
    assert verified.read_bytes() == pdf_bytes

    # Tampered file is rejected
    verified.write_bytes(b"%PDF-1.7 tampered")
    with pytest.raises(CacheError) as exc_info:
        cache2.get_verified("doc_persist_01", digest)
    assert exc_info.value.code == "SHA256_MISMATCH"


def test_cache_rejects_invalid_document_id_and_handles_disk_full(tmp_path: Path) -> None:
    pdf_bytes, digest = _make_pdf(tmp_path / "src2.pdf")
    cache = LocalDocumentCache(tmp_path / "cache", apply_acls=False)

    with pytest.raises(CacheError) as bad_id:
        cache.put_bytes("../evil.pdf", pdf_bytes, expected_sha256=digest)
    assert bad_id.value.code == "INVALID_DOCUMENT_ID"

    with patch.object(Path, "open", side_effect=OSError(errno.ENOSPC, "No space left")):
        with pytest.raises(CacheError) as disk_full:
            cache.put_bytes("doc_disk_full", pdf_bytes, expected_sha256=digest)
    assert disk_full.value.code == "DISK_FULL"
    assert not list((tmp_path / "cache").glob("*.tmp"))


def test_print_uses_cached_pdf_without_redownloading_and_marks_terminal(tmp_path: Path) -> None:
    pdf_bytes, digest = _make_pdf(tmp_path / "orig.pdf", pages=3)
    cache = LocalDocumentCache(tmp_path / "cache", apply_acls=False)
    cache.put_bytes("doc_cached_01", pdf_bytes, expected_sha256=digest, state="VALIDATED")

    ledger = SQLiteJobLedger(tmp_path / "m62.db")
    ledger.initialize()
    engine = LocalPrintingEngine(ledger=ledger, spooler=MockSpoolerAdapter())

    client = MagicMock()
    client.claim_processing_job.return_value = None
    client.poll.return_value = LeasedJob(
        job_id="pjob_cached_01",
        order_id="ord_cached_01",
        shop_id="shop_demo",
        station_id="stn_01",
        document_id="doc_cached_01",
        document_sha256=digest,
        print_settings={"copies": 1, "colorMode": "bw", "paperSize": "A4", "duplex": False},
        status="LEASED",
        lease_token="pflse_01",
        lease_expires_at="2099-01-01T00:00:00+00:00",
    )

    orch = AgentJobOrchestrator(
        client=client,
        engine=engine,
        temp_dir=tmp_path,
        document_cache=cache,
    )
    res = orch.run_once()

    assert res.final_status == "COMPLETED"
    client.download_document.assert_not_called()  # printed directly from local cache!
    assert cache.get_meta("doc_cached_01").state == "TERMINAL"
    assert cache.get_verified("doc_cached_01", digest) is not None  # retained for 24h!


def test_missing_cache_and_expired_kv_reports_reupload_required(tmp_path: Path) -> None:
    cache = LocalDocumentCache(tmp_path / "cache", apply_acls=False)
    ledger = SQLiteJobLedger(tmp_path / "m62_miss.db")
    ledger.initialize()
    engine = LocalPrintingEngine(ledger=ledger, spooler=MockSpoolerAdapter())

    client = MagicMock()
    client.claim_processing_job.return_value = None
    client.poll.return_value = LeasedJob(
        job_id="pjob_miss_01",
        order_id="ord_miss_01",
        shop_id="shop_demo",
        station_id="stn_01",
        document_id="doc_gone_01",
        document_sha256="a" * 64,
        print_settings={"copies": 1, "colorMode": "bw", "paperSize": "A4", "duplex": False},
        status="LEASED",
        lease_token="pflse_miss",
        lease_expires_at="2099-01-01T00:00:00+00:00",
    )
    client.download_document.side_effect = AgentClientError(
        409, "STORAGE_TRANSIENT_MISS", "expired"
    )

    orch = AgentJobOrchestrator(
        client=client, engine=engine, temp_dir=tmp_path, document_cache=cache
    )
    res = orch.run_once()

    assert res.final_status == "FAILED"
    client.report_fail.assert_called_once()
    assert client.report_fail.call_args.kwargs["error_code"] == "DOCUMENT_REUPLOAD_REQUIRED"


def test_transient_kv_miss_during_processing_does_not_fail_permanently(tmp_path: Path) -> None:
    cache = LocalDocumentCache(tmp_path / "cache", apply_acls=False)
    ledger = SQLiteJobLedger(tmp_path / "m62_tr.db")
    ledger.initialize()
    engine = LocalPrintingEngine(ledger=ledger, spooler=MockSpoolerAdapter())

    client = MagicMock()
    client.claim_processing_job.return_value = ClaimedProcessingJob(
        processing_job_id="dproc_tr",
        document_id="doc_tr",
        shop_id="shop_demo",
        document_sha256="b" * 64,
        attempt_count=1,
        lease_token="pflse_tr",
        download_path="/api/v1/agent/documents/doc_tr/download",
        lease_expires_at="2099-01-01T00:00:00+00:00",
    )
    client.download_processing_document.side_effect = AgentClientError(
        409, "STORAGE_TRANSIENT_MISS", "propagating"
    )

    orch = AgentJobOrchestrator(
        client=client, engine=engine, temp_dir=tmp_path, document_cache=cache
    )
    res = orch.process_one_document()

    assert res is not None
    assert res.final_status == "RETRY_TRANSIENT"
    client.submit_processing_result.assert_not_called()


def test_cleanup_protects_active_unpaid_and_ambiguous_jobs(tmp_path: Path) -> None:
    pdf_bytes, digest = _make_pdf(tmp_path / "clean.pdf")
    cache = LocalDocumentCache(tmp_path / "cache", apply_acls=False)
    old_time = datetime.now(timezone.utc) - timedelta(hours=30)
    recent_time = datetime.now(timezone.utc) - timedelta(hours=2)

    cache.put_bytes("doc_validated", pdf_bytes, expected_sha256=digest, state="VALIDATED", now=old_time)
    cache.put_bytes("doc_printing", pdf_bytes, expected_sha256=digest, state="PRINTING", now=old_time)
    cache.put_bytes("doc_unknown", pdf_bytes, expected_sha256=digest, state="UNKNOWN", now=old_time)
    cache.put_bytes("doc_recon", pdf_bytes, expected_sha256=digest, state="RECONCILIATION_REQUIRED", now=old_time)
    cache.put_bytes("doc_term_recent", pdf_bytes, expected_sha256=digest, state="TERMINAL", now=recent_time)
    cache.put_bytes("doc_term_old", pdf_bytes, expected_sha256=digest, state="TERMINAL", now=old_time)

    report = cache.cleanup_expired(retention_hours=24.0)
    assert report.deleted_count == 1
    assert report.kept_protected_count == 4
    assert report.kept_within_retention_count == 1
    assert report.errors_count == 0

    assert cache.get_verified("doc_term_old", digest) is None
    assert cache.get_verified("doc_validated", digest) is not None
    assert cache.get_verified("doc_printing", digest) is not None
    assert cache.get_verified("doc_unknown", digest) is not None
    assert cache.get_verified("doc_recon", digest) is not None
    assert cache.get_verified("doc_term_recent", digest) is not None
