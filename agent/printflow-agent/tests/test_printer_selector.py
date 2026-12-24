"""Automated tests for M1.3 printer selection compatibility checks."""

from __future__ import annotations

import pytest

from src.printing.models import DiscoveredPrinter, PrinterStatus, PrintSettings
from src.printing.selector import PrinterSelectionError, PrinterSelector


def _printer(
    name: str = "LaserJet",
    *,
    is_default: bool = True,
    is_available: bool = True,
    status: PrinterStatus = PrinterStatus.ONLINE,
    supports_color: bool | None = True,
    supports_duplex: bool | None = True,
    papers: tuple[str, ...] = ("A4", "LETTER"),
) -> DiscoveredPrinter:
    return DiscoveredPrinter(
        printer_id=f"prt_{name.lower().replace(' ', '_')}",
        name=name,
        is_default=is_default,
        status=status,
        is_available=is_available,
        supports_color=supports_color,
        supports_duplex=supports_duplex,
        supported_paper_sizes=papers,
        last_seen_at="2026-12-24T00:00:00+00:00",
    )


def test_selects_compatible_default_printer() -> None:
    selector = PrinterSelector()
    chosen = selector.select(
        [_printer("Color MFP", supports_color=True, supports_duplex=True)],
        PrintSettings(copies=2, color=True, duplex=True, paper_size="a4"),
    )
    assert chosen.name == "Color MFP"


def test_incompatible_paper_size_raises() -> None:
    selector = PrinterSelector()
    with pytest.raises(PrinterSelectionError) as exc:
        selector.select(
            [_printer(papers=("LETTER",))],
            PrintSettings(paper_size="A4"),
        )
    assert exc.value.code == "UNSUPPORTED_PAPER_SIZE"


def test_unsupported_color_mode_raises() -> None:
    selector = PrinterSelector()
    with pytest.raises(PrinterSelectionError) as exc:
        selector.select(
            [_printer(supports_color=False)],
            PrintSettings(color=True),
        )
    assert exc.value.code == "UNSUPPORTED_COLOR"


def test_unsupported_duplex_raises() -> None:
    selector = PrinterSelector()
    with pytest.raises(PrinterSelectionError) as exc:
        selector.select(
            [_printer(supports_duplex=False)],
            PrintSettings(duplex=True),
        )
    assert exc.value.code == "UNSUPPORTED_DUPLEX"


def test_offline_printer_raises() -> None:
    selector = PrinterSelector()
    with pytest.raises(PrinterSelectionError) as exc:
        selector.select(
            [_printer(is_available=False, status=PrinterStatus.OFFLINE)],
            PrintSettings(),
        )
    assert exc.value.code == "PRINTER_OFFLINE"


def test_missing_explicit_printer_raises() -> None:
    selector = PrinterSelector()
    with pytest.raises(PrinterSelectionError) as exc:
        selector.select(
            [_printer("Existing")],
            PrintSettings(),
            explicit_printer_name="Ghost Printer",
        )
    assert exc.value.code == "PRINTER_NOT_FOUND"


def test_no_default_printer_raises() -> None:
    selector = PrinterSelector()
    with pytest.raises(PrinterSelectionError) as exc:
        selector.select([_printer("NonDefault", is_default=False)], PrintSettings())
    assert exc.value.code == "NO_DEFAULT_PRINTER"


def test_unknown_capabilities_are_not_rejected() -> None:
    selector = PrinterSelector()
    p = _printer(supports_color=None, supports_duplex=None, papers=())
    chosen = selector.select([p], PrintSettings(color=True, duplex=True, paper_size="LEGAL"))
    assert chosen.name == p.name
