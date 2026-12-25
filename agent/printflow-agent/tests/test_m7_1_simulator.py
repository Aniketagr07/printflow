"""Comprehensive M7.1 Advanced Printer Simulator tests (zero physical printing)."""

from __future__ import annotations

import sys
from hashlib import sha256
from pathlib import Path

import pytest
from pypdf import PdfWriter

from src.config import AgentSettings
from src.main import main as cli_main
from src.printing.models import PrintSettings, SpoolerJobState
from src.printing.simulator import (
    FaultType,
    PrinterMode,
    SIMULATION_COMPLETION_MESSAGE,
    SimulatedPrinterDiscoveryService,
    SimulatedSpoolerAdapter,
    SimulatorSafetyError,
    VirtualPrinterProfile,
    VirtualPrinterRegistry,
    build_default_virtual_printers,
    create_spooler_adapter,
)
from src.queue.ledger import JobState, SQLiteJobLedger
from src.printing.engine import LocalPrintingEngine


def _make_pdf(path: Path, pages: int = 3) -> tuple[Path, str]:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=595, height=842)
    with path.open("wb") as handle:
        writer.write(handle)
    return path, sha256(path.read_bytes()).hexdigest()


def test_default_mode_is_simulated_and_cannot_enable_physical_fallback() -> None:
    settings = AgentSettings()
    assert settings.printer_mode == "SIMULATED"

    with pytest.raises(SimulatorSafetyError):
        SimulatedSpoolerAdapter(allow_physical_fallback=True)

    adapter = create_spooler_adapter(PrinterMode.SIMULATED)
    assert isinstance(adapter, SimulatedSpoolerAdapter)
    assert "win32print" not in sys.modules or adapter.mode == PrinterMode.SIMULATED


def test_default_virtual_printer_profiles_and_capability_validation(tmp_path: Path) -> None:
    pdf_path, digest = _make_pdf(tmp_path / "cap.pdf", pages=2)
    reg = VirtualPrinterRegistry(state_path=tmp_path / "sim.json")
    adapter = SimulatedSpoolerAdapter(reg, speed_multiplier=0.0)

    profiles = {p.printer_id: p for p in reg.list_printers()}
    assert set(profiles.keys()) == {"vprt_bw_laser_a", "vprt_color_inkjet_b", "vprt_bw_basic_c"}

    # Printer A: B&W duplex OK, colour rejected
    ok_a = adapter.submit_pdf(
        "vprt_bw_laser_a",
        pdf_path,
        PrintSettings(copies=1, color=False, duplex=True, paper_size="A4"),
        "j_a_ok",
        expected_sha256=digest,
        expected_page_count=2,
    )
    assert ok_a.accepted is True
    assert ok_a.spooler_job_id is not None and ok_a.spooler_job_id.startswith("sim_")
    assert SIMULATION_COMPLETION_MESSAGE in (ok_a.notes or "")

    bad_color = adapter.submit_pdf(
        "vprt_bw_laser_a",
        pdf_path,
        PrintSettings(copies=1, color=True, duplex=False, paper_size="A4"),
        "j_a_color",
    )
    assert bad_color.accepted is False
    assert bad_color.error_code == "UNSUPPORTED_COLOR_MODE"

    # Printer B: colour simplex OK, duplex rejected
    ok_b = adapter.submit_pdf(
        "vprt_color_inkjet_b",
        pdf_path,
        PrintSettings(copies=1, color=True, duplex=False, paper_size="A4"),
        "j_b_ok",
    )
    assert ok_b.accepted is True
    bad_duplex = adapter.submit_pdf(
        "vprt_color_inkjet_b",
        pdf_path,
        PrintSettings(copies=1, color=True, duplex=True, paper_size="A4"),
        "j_b_dup",
    )
    assert bad_duplex.accepted is False
    assert bad_duplex.error_code == "UNSUPPORTED_DUPLEX"

    # Printer C: B&W simplex OK, duplex & A3 rejected
    bad_c = adapter.submit_pdf(
        "vprt_bw_basic_c",
        pdf_path,
        PrintSettings(copies=1, color=False, duplex=True, paper_size="A4"),
        "j_c_dup",
    )
    assert bad_c.error_code == "UNSUPPORTED_DUPLEX"
    bad_a3 = adapter.submit_pdf(
        "vprt_bw_basic_c",
        pdf_path,
        PrintSettings(copies=1, color=False, duplex=False, paper_size="A3"),
        "j_c_a3",
    )
    assert bad_a3.error_code == "UNSUPPORTED_PAPER_SIZE"


def test_hash_and_page_count_mismatch_rejected(tmp_path: Path) -> None:
    pdf_path, digest = _make_pdf(tmp_path / "verify.pdf", pages=4)
    adapter = SimulatedSpoolerAdapter(VirtualPrinterRegistry())

    bad_sha = adapter.submit_pdf(
        "vprt_bw_laser_a",
        pdf_path,
        PrintSettings(),
        "j_bad_sha",
        expected_sha256="0" * 64,
    )
    assert bad_sha.accepted is False
    assert bad_sha.error_code == "SHA256_MISMATCH"

    bad_pages = adapter.submit_pdf(
        "vprt_bw_laser_a",
        pdf_path,
        PrintSettings(),
        "j_bad_pages",
        expected_sha256=digest,
        expected_page_count=99,
    )
    assert bad_pages.accepted is False
    assert bad_pages.error_code == "PAGE_COUNT_MISMATCH"


def test_fault_simulation_offline_paper_out_jam_queue_full_network_and_low_toner(
    tmp_path: Path,
) -> None:
    pdf_path, _ = _make_pdf(tmp_path / "fault.pdf", pages=2)
    reg = VirtualPrinterRegistry()
    adapter = SimulatedSpoolerAdapter(reg, speed_multiplier=0.0)

    # Offline
    reg.set_offline("vprt_bw_laser_a")
    r = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_off")
    assert r.accepted is False and r.error_code == "PRINTER_OFFLINE"

    # Paper out
    reg.clear_fault("vprt_bw_laser_a")
    reg.set_fault("vprt_bw_laser_a", FaultType.PAPER_OUT)
    r = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_out")
    assert r.accepted is False and r.error_code == "PAPER_OUT"

    # Paper jam => uncertain=True (must never auto-retry!)
    reg.set_fault("vprt_bw_laser_a", FaultType.PAPER_JAM)
    r = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_jam")
    assert r.accepted is False and r.error_code == "PAPER_JAM" and r.uncertain is True

    # Network interruption => uncertain=True
    reg.set_fault("vprt_bw_laser_a", FaultType.NETWORK_INTERRUPTION)
    r = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_net")
    assert r.accepted is False and r.error_code == "NETWORK_INTERRUPTION" and r.uncertain is True

    # Queue full
    reg.set_fault("vprt_bw_laser_a", FaultType.QUEUE_FULL)
    r = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_qfull")
    assert r.accepted is False and r.error_code == "QUEUE_FULL"

    # Pause / resume
    reg.clear_fault("vprt_bw_laser_a")
    reg.pause("vprt_bw_laser_a")
    r = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_paused")
    assert r.accepted is False and r.error_code == "PRINTER_PAUSED"
    reg.resume("vprt_bw_laser_a")

    # Low toner warns but completes
    reg.set_fault("vprt_bw_laser_a", FaultType.LOW_TONER)
    r = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_toner")
    assert r.accepted is True and "LOW_TONER_WARNING" in (r.notes or "")


def test_duplicate_dispatch_prevented_and_history_persists_across_restart(tmp_path: Path) -> None:
    pdf_path, digest = _make_pdf(tmp_path / "dup.pdf", pages=2)
    state_file = tmp_path / "sim_state.json"

    reg1 = VirtualPrinterRegistry(state_path=state_file)
    adapter1 = SimulatedSpoolerAdapter(reg1, speed_multiplier=0.0)
    first = adapter1.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_dup_1", expected_sha256=digest)
    assert first.accepted is True

    dup = adapter1.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_dup_1", expected_sha256=digest)
    assert dup.accepted is False and dup.error_code == "DUPLICATE_SIMULATED_JOB"

    # Simulate restart by loading from state file into new registry
    reg2 = VirtualPrinterRegistry(state_path=state_file)
    reloaded = reg2.find_job_by_print_id("j_dup_1")
    assert reloaded is not None
    assert reloaded.completion_mode == "SIMULATED"
    assert reloaded.state == SpoolerJobState.COMPLETED
    assert reloaded.document_sha256 == digest
    assert SIMULATION_COMPLETION_MESSAGE in (reloaded.notes or "")


def test_cancellation_queue_ordering_and_deterministic_timing(tmp_path: Path) -> None:
    pdf_path, _ = _make_pdf(tmp_path / "order.pdf", pages=3)
    sleeps: list[float] = []
    reg = VirtualPrinterRegistry()
    adapter = SimulatedSpoolerAdapter(reg, speed_multiplier=10.0, sleep_fn=sleeps.append)

    r1 = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(copies=1), "j_ord_1")
    r2 = adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(copies=2), "j_ord_2")
    assert r1.accepted and r2.accepted
    # Deterministic sleep recorded: 3 + 6 = 9 ticks of 0.1s
    assert len(sleeps) == 9
    jobs = reg.list_job_records("vprt_bw_laser_a")
    assert [j.job_id for j in jobs] == ["j_ord_1", "j_ord_2"]

    # Cancel during printing via sleep hook
    cancel_adapter = SimulatedSpoolerAdapter(reg, speed_multiplier=1.0)
    def _cancel_mid(dt: float) -> None:
        current = reg.find_job_by_print_id("j_cancel_mid")
        if current:
            cancel_adapter.cancel_job("vprt_bw_laser_a", current.spooler_job_id)
    cancel_adapter._sleep = _cancel_mid
    rc = cancel_adapter.submit_pdf("vprt_bw_laser_a", pdf_path, PrintSettings(), "j_cancel_mid")
    assert rc.accepted is False and rc.error_code == "JOB_CANCELLED"


def test_engine_integration_with_unknown_protection_and_cli_controls(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    pdf_path, _ = _make_pdf(tmp_path / "eng.pdf", pages=2)
    state_file = tmp_path / "cli_sim.json"
    reg = VirtualPrinterRegistry(state_path=state_file)
    ledger = SQLiteJobLedger(tmp_path / "eng.db")
    ledger.initialize()

    engine = LocalPrintingEngine(
        ledger=ledger,
        discovery=SimulatedPrinterDiscoveryService(reg),  # type: ignore[arg-type]
        spooler=SimulatedSpoolerAdapter(reg, speed_multiplier=0.0),
    )

    # Normal simulated print via LocalPrintingEngine
    out = engine.submit_pdf(pdf_path, settings=PrintSettings(), idempotency_key="ord:sim-01")
    assert out.ok is True
    assert out.job is not None and out.job.spooler_job_id and out.job.spooler_job_id.startswith("sim_")

    # Duplicate idempotency key rejected
    dup = engine.submit_pdf(pdf_path, settings=PrintSettings(), idempotency_key="ord:sim-01")
    assert dup.ok is False and dup.status == "DUPLICATE_REJECTED"

    # Pre-submit paper jam is caught safely at printer selection time
    reg.set_fault("vprt_bw_laser_a", FaultType.PAPER_JAM)
    pre_jam = engine.submit_pdf(pdf_path, settings=PrintSettings(), idempotency_key="ord:sim-02")
    assert pre_jam.ok is False and pre_jam.status == "PRINTER_SELECTION_FAILED"
    reg.clear_fault("vprt_bw_laser_a")

    # Mid-job paper jam (after selection) produces UNKNOWN and NEVER auto-retries!
    def _inject_jam_mid_job(_dt: float) -> None:
        reg.set_fault("vprt_bw_laser_a", FaultType.PAPER_JAM)
    mid_adapter = SimulatedSpoolerAdapter(reg, speed_multiplier=10.0, sleep_fn=_inject_jam_mid_job)
    mid_engine = LocalPrintingEngine(
        ledger=ledger,
        discovery=SimulatedPrinterDiscoveryService(reg),  # type: ignore[arg-type]
        spooler=mid_adapter,
    )
    jam = mid_engine.submit_pdf(pdf_path, settings=PrintSettings(), idempotency_key="ord:sim-03")
    assert jam.ok is False and jam.status == "UNKNOWN"
    assert jam.job is not None and jam.job.state == JobState.UNKNOWN

    # Local CLI controls work without public endpoints
    monkeypatch.setenv("PRINTFLOW_SIMULATOR_STATE_PATH", str(state_file))
    assert cli_main(["simulator", "status"]) == 0
    assert cli_main(["simulator", "clear-fault", "vprt_bw_laser_a"]) == 0
    assert cli_main(["simulator", "jobs"]) == 0
    captured = capsys.readouterr().out
    assert "vprt_bw_laser_a" in captured
    assert "SIMULATED" in captured
