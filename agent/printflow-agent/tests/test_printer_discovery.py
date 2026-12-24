"""Automated tests for M1.1 Windows printer discovery (mocked Windows API)."""

from __future__ import annotations

from src.printing.models import PrinterStatus
from src.printing.win32_discovery import (
    PrinterDiscoveryService,
    RawPrinterCapabilities,
    WindowsPrinterApi,
)


class FakePrinterApi(WindowsPrinterApi):
    def __init__(
        self,
        names: list[str],
        default_name: str | None = None,
        statuses: dict[str, tuple[PrinterStatus, bool]] | None = None,
        caps: dict[str, RawPrinterCapabilities] | None = None,
        raise_caps_for: set[str] | None = None,
        raise_status_for: set[str] | None = None,
    ) -> None:
        self.names = names
        self.default_name = default_name
        self.statuses = statuses or {}
        self.caps = caps or {}
        self.raise_caps_for = raise_caps_for or set()
        self.raise_status_for = raise_status_for or set()

    def enum_printer_names(self) -> list[str]:
        return list(self.names)

    def get_default_printer_name(self) -> str | None:
        return self.default_name

    def get_printer_status(self, printer_name: str) -> tuple[PrinterStatus, bool]:
        if printer_name in self.raise_status_for:
            raise RuntimeError("Access denied")
        return self.statuses.get(printer_name, (PrinterStatus.ONLINE, True))

    def get_capabilities(self, printer_name: str) -> RawPrinterCapabilities:
        if printer_name in self.raise_caps_for:
            raise RuntimeError("Capability probe unsupported")
        return self.caps.get(printer_name, RawPrinterCapabilities())


def test_no_printers_available() -> None:
    svc = PrinterDiscoveryService(api=FakePrinterApi(names=[]))
    assert svc.list_printers() == []
    health = svc.health_check()
    assert health["status"] == "degraded"
    assert health["total_printers"] == 0
    assert health["available_printers"] == 0
    assert health["default_printer"] is None


def test_one_printer_default_and_capabilities() -> None:
    api = FakePrinterApi(
        names=["HP LaserJet Pro"],
        default_name="hp laserjet pro",
        statuses={"HP LaserJet Pro": (PrinterStatus.ONLINE, True)},
        caps={
            "HP LaserJet Pro": RawPrinterCapabilities(
                supports_color=False,
                supports_duplex=True,
                supported_paper_sizes=("A4", "Letter"),
            )
        },
    )
    svc = PrinterDiscoveryService(api=api)
    printers = svc.list_printers()
    assert len(printers) == 1
    p = printers[0]
    assert p.name == "HP LaserJet Pro"
    assert p.printer_id.startswith("prt_")
    assert p.is_default is True
    assert p.status == PrinterStatus.ONLINE
    assert p.is_available is True
    assert p.supports_color is False
    assert p.supports_duplex is True
    assert p.supported_paper_sizes == ("A4", "Letter")
    assert p.last_seen_at

    health = svc.health_check()
    assert health["status"] == "ok"
    assert health["default_printer"] == "HP LaserJet Pro"


def test_offline_printer_reported_unavailable() -> None:
    api = FakePrinterApi(
        names=["Office Printer"],
        default_name="Office Printer",
        statuses={"Office Printer": (PrinterStatus.OFFLINE, False)},
    )
    svc = PrinterDiscoveryService(api=api)
    printers = svc.list_printers()
    assert len(printers) == 1
    assert printers[0].status == PrinterStatus.OFFLINE
    assert printers[0].is_available is False
    assert svc.health_check()["status"] == "degraded"


def test_capability_and_status_failures_handled_gracefully() -> None:
    api = FakePrinterApi(
        names=["Flaky Printer", "Healthy Printer"],
        default_name="Healthy Printer",
        raise_caps_for={"Flaky Printer"},
        raise_status_for={"Flaky Printer"},
    )
    svc = PrinterDiscoveryService(api=api)
    printers = svc.list_printers()
    assert len(printers) == 2

    flaky = svc.get_printer("Flaky Printer")
    assert flaky is not None
    assert flaky.status == PrinterStatus.UNKNOWN
    assert flaky.is_available is False
    assert flaky.capabilities_error is not None

    healthy = svc.get_printer("Healthy Printer")
    assert healthy is not None
    assert healthy.is_available is True
    assert healthy.is_default is True
