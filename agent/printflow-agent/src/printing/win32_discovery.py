"""Windows printer discovery service using pywin32 with injectable adapter."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass

from src.printing.models import (
    DiscoveredPrinter,
    PrinterStatus,
    make_printer_id,
    utc_now_iso,
)


@dataclass(frozen=True, slots=True)
class RawPrinterCapabilities:
    """Raw capability probe result for a single printer."""

    supports_color: bool | None = None
    supports_duplex: bool | None = None
    supported_paper_sizes: tuple[str, ...] = ()
    error: str | None = None


class WindowsPrinterApi(ABC):
    """Injectable Windows printer API contract for testing without hardware."""

    @abstractmethod
    def enum_printer_names(self) -> list[str]:
        """Return installed local and connected printer names."""

    @abstractmethod
    def get_default_printer_name(self) -> str | None:
        """Return the Windows default printer name, or None if unavailable."""

    @abstractmethod
    def get_printer_status(self, printer_name: str) -> tuple[PrinterStatus, bool]:
        """Return `(normalized_status, is_available)` for the given printer."""

    @abstractmethod
    def get_capabilities(self, printer_name: str) -> RawPrinterCapabilities:
        """Probe paper sizes, color, and duplex capabilities for a printer."""


class PyWin32PrinterApi(WindowsPrinterApi):
    """Real Windows printer API implementation backed by pywin32."""

    def enum_printer_names(self) -> list[str]:
        import win32print

        flags = win32print.PRINTER_ENUM_LOCAL | win32print.PRINTER_ENUM_CONNECTIONS
        entries = win32print.EnumPrinters(flags)
        return [str(entry[2]) for entry in entries if len(entry) > 2 and entry[2]]

    def get_default_printer_name(self) -> str | None:
        import win32print

        try:
            name = win32print.GetDefaultPrinter()
            return str(name) if name else None
        except Exception:
            return None

    def get_printer_status(self, printer_name: str) -> tuple[PrinterStatus, bool]:
        import win32print

        handle = None
        try:
            handle = win32print.OpenPrinter(printer_name)
            info = win32print.GetPrinter(handle, 2)
            status_mask = int(info.get("Status", 0))
            attributes = int(info.get("Attributes", 0))

            if (status_mask & win32print.PRINTER_STATUS_OFFLINE) or (
                attributes & win32print.PRINTER_ATTRIBUTE_WORK_OFFLINE
            ):
                return (PrinterStatus.OFFLINE, False)

            if status_mask & win32print.PRINTER_STATUS_PAUSED:
                return (PrinterStatus.PAUSED, False)

            error_mask = (
                win32print.PRINTER_STATUS_ERROR
                | win32print.PRINTER_STATUS_PAPER_JAM
                | win32print.PRINTER_STATUS_PAPER_OUT
                | win32print.PRINTER_STATUS_USER_INTERVENTION
            )
            if status_mask & error_mask:
                return (PrinterStatus.ERROR, False)

            return (PrinterStatus.ONLINE, True)
        except Exception:
            return (PrinterStatus.UNKNOWN, False)
        finally:
            if handle is not None:
                try:
                    win32print.ClosePrinter(handle)
                except Exception:
                    pass

    def get_capabilities(self, printer_name: str) -> RawPrinterCapabilities:
        import win32con
        import win32print

        port_name = ""
        handle = None
        errors: list[str] = []

        try:
            handle = win32print.OpenPrinter(printer_name)
            info = win32print.GetPrinter(handle, 2)
            port_name = str(info.get("pPortName", "") or "")
        except Exception as exc:
            return RawPrinterCapabilities(error=f"OpenPrinter failed: {exc}")
        finally:
            if handle is not None:
                try:
                    win32print.ClosePrinter(handle)
                except Exception:
                    pass

        supports_color: bool | None = None
        supports_duplex: bool | None = None
        paper_sizes: tuple[str, ...] = ()

        try:
            dc_color = getattr(win32con, "DC_COLORDEVICE", 32)
            raw_color = win32print.DeviceCapabilities(printer_name, port_name, dc_color)
            if isinstance(raw_color, int):
                supports_color = raw_color > 0
        except Exception as exc:
            errors.append(f"color: {exc}")

        try:
            dc_duplex = getattr(win32con, "DC_DUPLEX", 7)
            raw_duplex = win32print.DeviceCapabilities(printer_name, port_name, dc_duplex)
            if isinstance(raw_duplex, int):
                supports_duplex = raw_duplex > 0
        except Exception as exc:
            errors.append(f"duplex: {exc}")

        try:
            dc_papernames = getattr(win32con, "DC_PAPERNAMES", 16)
            raw_papers = win32print.DeviceCapabilities(
                printer_name, port_name, dc_papernames
            )
            if isinstance(raw_papers, (list, tuple)):
                cleaned: list[str] = []
                seen: set[str] = set()
                for item in raw_papers:
                    name = str(item).strip()
                    if name and name not in seen:
                        seen.add(name)
                        cleaned.append(name)
                paper_sizes = tuple(cleaned)
        except Exception as exc:
            errors.append(f"paper_sizes: {exc}")

        return RawPrinterCapabilities(
            supports_color=supports_color,
            supports_duplex=supports_duplex,
            supported_paper_sizes=paper_sizes,
            error="; ".join(errors) if errors else None,
        )


class PrinterDiscoveryService:
    """Discovers Windows printers and exposes structured status and health checks."""

    def __init__(self, api: WindowsPrinterApi | None = None) -> None:
        self.api = api if api is not None else PyWin32PrinterApi()

    def list_printers(self) -> list[DiscoveredPrinter]:
        default_name = self.api.get_default_printer_name()
        default_key = default_name.strip().lower() if default_name else None
        now_iso = utc_now_iso()

        results: list[DiscoveredPrinter] = []
        for name in self.api.enum_printer_names():
            clean_name = name.strip()
            if not clean_name:
                continue

            is_default = default_key is not None and clean_name.lower() == default_key
            try:
                status, is_available = self.api.get_printer_status(clean_name)
            except Exception:
                status, is_available = PrinterStatus.UNKNOWN, False

            try:
                caps = self.api.get_capabilities(clean_name)
            except Exception as exc:
                caps = RawPrinterCapabilities(error=str(exc))

            results.append(
                DiscoveredPrinter(
                    printer_id=make_printer_id(clean_name),
                    name=clean_name,
                    is_default=is_default,
                    status=status,
                    is_available=is_available,
                    supports_color=caps.supports_color,
                    supports_duplex=caps.supports_duplex,
                    supported_paper_sizes=caps.supported_paper_sizes,
                    last_seen_at=now_iso,
                    capabilities_error=caps.error,
                )
            )
        return results

    def get_printer(self, name: str) -> DiscoveredPrinter | None:
        query = name.strip()
        if not query:
            return None
        query_lower = query.lower()
        for printer in self.list_printers():
            if printer.name.lower() == query_lower or printer.printer_id == query:
                return printer
        return None

    def health_check(self) -> dict[str, object]:
        printers = self.list_printers()
        available = [p for p in printers if p.is_available]
        default_printer = next((p.name for p in printers if p.is_default), None)
        status = "ok" if available else "degraded"
        return {
            "status": status,
            "total_printers": len(printers),
            "available_printers": len(available),
            "default_printer": default_printer,
            "printers": [p.to_dict() for p in printers],
        }
