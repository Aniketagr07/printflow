"""Automated tests for M4 Python agent HMAC signing, secret store, and orchestrator."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path
from unittest.mock import MagicMock

from pypdf import PdfWriter

from src.cloud.agent_client import LeasedJob
from src.cloud.orchestrator import AgentJobOrchestrator
from src.printing.engine import LocalPrintingEngine
from src.printing.models import PrinterStatus
from src.printing.spooler import MockSpoolerAdapter
from src.printing.win32_discovery import (
    PrinterDiscoveryService,
    RawPrinterCapabilities,
    WindowsPrinterApi,
)
from src.queue.ledger import JobState, SQLiteJobLedger
from src.security.hmac_auth import build_canonical_request, sign_request
from src.security.secret_store import InMemorySecretStore, StationCredentials


class _FakePrinterApi(WindowsPrinterApi):
    def enum_printer_names(self) -> list[str]:
        return ["Sim Printer"]

    def get_default_printer_name(self) -> str | None:
        return "Sim Printer"

    def get_printer_status(self, printer_name: str) -> tuple[PrinterStatus, bool]:
        return (PrinterStatus.ONLINE, True)

    def get_capabilities(self, printer_name: str) -> RawPrinterCapabilities:
        return RawPrinterCapabilities(
            supports_color=True,
            supports_duplex=True,
            supported_paper_sizes=("A4",),
        )


def _make_pdf(tmp_path: Path) -> tuple[Path, str]:
    path = tmp_path / "m4_sample.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=595, height=842)
    with path.open("wb") as handle:
        writer.write(handle)
    return path, sha256(path.read_bytes()).hexdigest()


def test_cross_language_hmac_vector_matches_typescript() -> None:
    body = b'{"hello":"printflow"}'
    body_hash, sig = sign_request(
        method="POST",
        path="/api/v1/agent/poll?unused=1",
        timestamp="1766600000",
        nonce="nonce_vector_01",
        body_bytes=body,
        secret="pfsec_shared_test_vector_secret",
    )
    assert body_hash == "74db9b93b3e1886b28b080b57c30b683b74e51400be78b42c979446d1d56920a"
    assert sig == "e40444ba768dd75d232d101c8b5a3f9da1a711d0a6ca7b7ffd11cb37f4332c06"

    canonical = build_canonical_request(
        method="post",
        path="/api/v1/agent/poll?ignored=true",
        timestamp="1766600000",
        nonce="nonce_vector_01",
        body_sha256=body_hash,
    )
    assert canonical == (
        "POST\n"
        "/api/v1/agent/poll\n"
        "1766600000\n"
        "nonce_vector_01\n"
        "74db9b93b3e1886b28b080b57c30b683b74e51400be78b42c979446d1d56920a"
    )


def test_in_memory_secret_store_roundtrip() -> None:
    store = InMemorySecretStore()
    creds = StationCredentials(
        station_id="stn_1",
        shop_id="shop_1",
        credential_id="cred_1",
        secret="pfsec_secret",
    )
    store.save_credentials(creds)
    loaded = store.load_credentials("stn_1")
    assert loaded == creds
    store.delete_credentials("stn_1")
    assert store.load_credentials("stn_1") is None


def test_orchestrator_full_lifecycle_and_temp_cleanup(tmp_path: Path) -> None:
    pdf_path, digest = _make_pdf(tmp_path)
    dl_copy = tmp_path / "dl.pdf"
    dl_copy.write_bytes(pdf_path.read_bytes())

    ledger = SQLiteJobLedger(tmp_path / "agent.db")
    ledger.initialize()
    spooler = MockSpoolerAdapter()
    engine = LocalPrintingEngine(
        ledger=ledger,
        discovery=PrinterDiscoveryService(api=_FakePrinterApi()),
        spooler=spooler,
    )

    leased = LeasedJob(
        job_id="pjob_001",
        order_id="ord_001",
        shop_id="shop_1",
        station_id="stn_1",
        document_id="doc_001",
        document_sha256=digest,
        print_settings={"copies": 1, "colorMode": "bw", "duplex": False, "paperSize": "A4"},
        status="LEASED",
        lease_token="pflse_tok",
        lease_expires_at="2099-01-01T00:00:00+00:00",
    )

    client = MagicMock()
    client.poll.return_value = leased
    client.download_document.return_value = dl_copy

    orch = AgentJobOrchestrator(client=client, engine=engine, temp_dir=tmp_path)
    result = orch.run_once()

    assert result.final_status == "COMPLETED"
    assert len(spooler.submitted_calls) == 1
    assert not dl_copy.exists()  # temp PDF cleaned up securely!
    client.report_complete.assert_called_once()


def test_orchestrator_spooler_crash_reports_unknown_and_never_retries(tmp_path: Path) -> None:
    pdf_path, digest = _make_pdf(tmp_path)
    dl_copy = tmp_path / "dl_crash.pdf"
    dl_copy.write_bytes(pdf_path.read_bytes())

    ledger = SQLiteJobLedger(tmp_path / "crash.db")
    ledger.initialize()
    spooler = MockSpoolerAdapter(raise_on_submit=RuntimeError("Simulated spooler crash"))
    engine = LocalPrintingEngine(
        ledger=ledger,
        discovery=PrinterDiscoveryService(api=_FakePrinterApi()),
        spooler=spooler,
    )

    leased = LeasedJob(
        job_id="pjob_crash",
        order_id="ord_crash",
        shop_id="shop_1",
        station_id="stn_1",
        document_id="doc_crash",
        document_sha256=digest,
        print_settings={"copies": 1, "colorMode": "bw", "duplex": False, "paperSize": "A4"},
        status="LEASED",
        lease_token="pflse_crash",
        lease_expires_at="2099-01-01T00:00:00+00:00",
    )

    client = MagicMock()
    client.poll.return_value = leased
    client.download_document.return_value = dl_copy

    orch = AgentJobOrchestrator(client=client, engine=engine, temp_dir=tmp_path)
    res1 = orch.run_once()
    assert res1.final_status == "UNKNOWN"
    assert len(spooler.submitted_calls) == 1
    local_job = ledger.get_job_by_idempotency_key("order:ord_crash")
    assert local_job is not None
    assert local_job.state == JobState.UNKNOWN

    # Re-polling the same order MUST escalate to RECONCILIATION_REQUIRED, NEVER re-submit!
    dl_copy2 = tmp_path / "dl_crash2.pdf"
    dl_copy2.write_bytes(pdf_path.read_bytes())
    client.download_document.return_value = dl_copy2
    res2 = orch.run_once()
    assert res2.final_status == "RECONCILIATION_REQUIRED"
    assert len(spooler.submitted_calls) == 1
