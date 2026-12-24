"""Interface for Windows printer discovery and print job execution.

M0 Safety Note: This module defines contracts only. It MUST NOT submit any
real print jobs or touch the Windows Print Spooler in M0.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True, slots=True)
class PrinterInfo:
    """Basic metadata describing a discovered printer."""

    name: str
    is_default: bool = False
    is_online: bool = False
    supports_color: bool = False
    supports_duplex: bool = False


@dataclass(frozen=True, slots=True)
class PrintJobRequest:
    """Validated request to submit a printable PDF to a target printer."""

    job_id: str
    printer_name: str
    pdf_path: Path
    copies: int = 1
    color: bool = False
    duplex: bool = False


@dataclass(frozen=True, slots=True)
class PrintJobResult:
    """Outcome of a print submission attempt."""

    job_id: str
    accepted: bool
    spooler_job_id: str | None = None
    error: str | None = None


class PrinterBackend(ABC):
    """Contract for discovering printers and submitting jobs."""

    @abstractmethod
    def list_printers(self) -> list[PrinterInfo]:
        """Discover printers available to this station."""

    @abstractmethod
    def submit_job(self, request: PrintJobRequest) -> PrintJobResult:
        """Submit a validated PDF print job (not implemented in M0)."""
