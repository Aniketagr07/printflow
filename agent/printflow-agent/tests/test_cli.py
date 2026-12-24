"""Automated tests for M1.7 local printing engine CLI."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

from pypdf import PdfWriter

from src.main import main
from src.printing.models import DiscoveredPrinter, PrinterStatus


def _make_pdf(tmp_path: Path) -> Path:
    path = tmp_path / "cli_test.pdf"
    writer = PdfWriter()
    writer.add_blank_page(width=595, height=842)
    with path.open("wb") as handle:
        writer.write(handle)
    return path


def _fake_printer() -> DiscoveredPrinter:
    return DiscoveredPrinter(
        printer_id="prt_cli",
        name="CLI Laser",
        is_default=True,
        status=PrinterStatus.ONLINE,
        is_available=True,
        supports_color=True,
        supports_duplex=True,
        supported_paper_sizes=("A4",),
        last_seen_at="2026-12-24T00:00:00+00:00",
    )


def test_cli_printers_list_and_status(capsys) -> None:
    fake = _fake_printer()
    with patch("src.main.PrinterDiscoveryService") as mock_svc_cls:
        mock_svc_cls.return_value.list_printers.return_value = [fake]
        mock_svc_cls.return_value.health_check.return_value = {
            "status": "ok",
            "total_printers": 1,
            "available_printers": 1,
            "default_printer": "CLI Laser",
            "printers": [fake.to_dict()],
        }
        assert main(["printers", "list"]) == 0
        out = json.loads(capsys.readouterr().out)
        assert out[0]["name"] == "CLI Laser"

        assert main(["printers", "status"]) == 0
        health = json.loads(capsys.readouterr().out)
        assert health["status"] == "ok"


def test_cli_pdf_inspect(tmp_path: Path, capsys) -> None:
    pdf = _make_pdf(tmp_path)
    assert main(["pdf", "inspect", str(pdf)]) == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["is_valid"] is True
    assert payload["page_count"] == 1


def test_cli_print_submit_dry_run_and_jobs_list(tmp_path: Path, capsys, monkeypatch) -> None:
    pdf = _make_pdf(tmp_path)
    monkeypatch.setenv("PRINTFLOW_SQLITE_PATH", str(tmp_path / "cli_ledger.db"))
    fake = _fake_printer()

    with patch("src.printing.win32_discovery.PrinterDiscoveryService.list_printers", return_value=[fake]):
        rc = main(["print", "submit", str(pdf), "--printer", "CLI Laser", "--dry-run"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["dry_run"] is True
    assert payload["status"] == "DRY_RUN_READY"

    assert main(["jobs", "list"]) == 0
    jobs = json.loads(capsys.readouterr().out)
    assert jobs == []


def test_cli_print_submit_rejects_bad_copies(tmp_path: Path, capsys) -> None:
    pdf = _make_pdf(tmp_path)
    rc = main(["print", "submit", str(pdf), "--copies", "0", "--dry-run"])
    assert rc == 2
    payload = json.loads(capsys.readouterr().out)
    assert payload["error"] == "INVALID_PRINT_SETTINGS"
