"""Printer discovery and job execution interfaces (no real printing in M0)."""

from src.printing.discovery import PrinterBackend, PrinterInfo, PrintJobRequest, PrintJobResult

__all__ = [
    "PrinterBackend",
    "PrinterInfo",
    "PrintJobRequest",
    "PrintJobResult",
]
