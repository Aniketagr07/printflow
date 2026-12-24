"""Printer selection service enforcing availability and capability compatibility."""

from __future__ import annotations

from src.printing.models import DiscoveredPrinter, PrintSettings


class PrinterSelectionError(Exception):
    """Raised when no compatible, available printer can be selected."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        self.message = message
        super().__init__(message)


class PrinterSelector:
    """Selects an explicit or default printer without silent incompatible fallback."""

    def select(
        self,
        printers: list[DiscoveredPrinter],
        settings: PrintSettings,
        explicit_printer_name: str | None = None,
    ) -> DiscoveredPrinter:
        requested = explicit_printer_name.strip() if explicit_printer_name else ""
        if requested:
            selected = next(
                (
                    p
                    for p in printers
                    if p.name.lower() == requested.lower() or p.printer_id == requested
                ),
                None,
            )
            if selected is None:
                raise PrinterSelectionError(
                    "PRINTER_NOT_FOUND",
                    f"Printer '{requested}' is not installed on this station.",
                )
        else:
            selected = next((p for p in printers if p.is_default), None)
            if selected is None:
                raise PrinterSelectionError(
                    "NO_DEFAULT_PRINTER",
                    "No default printer is configured on this station.",
                )

        self._validate_compatibility(selected, settings)
        return selected

    @staticmethod
    def _validate_compatibility(
        printer: DiscoveredPrinter,
        settings: PrintSettings,
    ) -> None:
        if not printer.is_available:
            raise PrinterSelectionError(
                "PRINTER_OFFLINE",
                f"Printer '{printer.name}' is unavailable (status: {printer.status.value}).",
            )

        if printer.supported_paper_sizes:
            normalized_supported = {
                size.strip().upper() for size in printer.supported_paper_sizes if size.strip()
            }
            if normalized_supported and settings.paper_size not in normalized_supported:
                raise PrinterSelectionError(
                    "UNSUPPORTED_PAPER_SIZE",
                    f"Printer '{printer.name}' does not support paper size "
                    f"'{settings.paper_size}'. Supported: {sorted(normalized_supported)}.",
                )

        if settings.color and printer.supports_color is False:
            raise PrinterSelectionError(
                "UNSUPPORTED_COLOR",
                f"Printer '{printer.name}' does not support color printing.",
            )

        if settings.duplex and printer.supports_duplex is False:
            raise PrinterSelectionError(
                "UNSUPPORTED_DUPLEX",
                f"Printer '{printer.name}' does not support duplex printing.",
            )
