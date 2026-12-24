"""Structured data models for PrintFlow M1 local Windows printing engine."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from enum import Enum
from hashlib import sha256


class PrinterStatus(str, Enum):
    """Normalized operational state of a discovered Windows printer."""

    ONLINE = "ONLINE"
    OFFLINE = "OFFLINE"
    PAUSED = "PAUSED"
    ERROR = "ERROR"
    UNKNOWN = "UNKNOWN"


class SpoolerJobState(str, Enum):
    """Normalized state reported by the Windows Print Spooler."""

    QUEUED = "QUEUED"
    SPOOLING = "SPOOLING"
    SUBMITTED = "SUBMITTED"
    PRINTING = "PRINTING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"
    UNKNOWN = "UNKNOWN"


@dataclass(frozen=True, slots=True)
class PrintSettings:
    """Validated per-job printing settings."""

    copies: int = 1
    color: bool = False
    duplex: bool = False
    paper_size: str = "A4"

    def __post_init__(self) -> None:
        if not (1 <= self.copies <= 100):
            raise ValueError("copies must be between 1 and 100")
        normalized = self.paper_size.strip().upper()
        if not normalized:
            raise ValueError("paper_size cannot be empty or whitespace")
        object.__setattr__(self, "paper_size", normalized)

    def to_dict(self) -> dict[str, object]:
        return {
            "copies": self.copies,
            "color": self.color,
            "duplex": self.duplex,
            "paper_size": self.paper_size,
        }


@dataclass(frozen=True, slots=True)
class DiscoveredPrinter:
    """Structured metadata for a printer discovered on the Windows host."""

    printer_id: str
    name: str
    is_default: bool
    status: PrinterStatus
    is_available: bool
    supports_color: bool | None
    supports_duplex: bool | None
    supported_paper_sizes: tuple[str, ...]
    last_seen_at: str
    capabilities_error: str | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "printer_id": self.printer_id,
            "name": self.name,
            "is_default": self.is_default,
            "status": self.status.value,
            "is_available": self.is_available,
            "supports_color": self.supports_color,
            "supports_duplex": self.supports_duplex,
            "supported_paper_sizes": list(self.supported_paper_sizes),
            "last_seen_at": self.last_seen_at,
            "capabilities_error": self.capabilities_error,
        }


@dataclass(frozen=True, slots=True)
class SpoolerJobInfo:
    """Snapshot of a single job inside the Windows Print Spooler."""

    spooler_job_id: str
    printer_name: str
    document_name: str
    state: SpoolerJobState
    status_code: int | None = None
    raw_status: str | None = None
    pages_printed: int | None = None
    total_pages: int | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "spooler_job_id": self.spooler_job_id,
            "printer_name": self.printer_name,
            "document_name": self.document_name,
            "state": self.state.value,
            "status_code": self.status_code,
            "raw_status": self.raw_status,
            "pages_printed": self.pages_printed,
            "total_pages": self.total_pages,
        }


@dataclass(frozen=True, slots=True)
class SpoolerSubmissionResult:
    """Outcome of attempting to submit a PDF to the Windows spooler adapter."""

    accepted: bool
    spooler_job_id: str | None = None
    submitted_at: str | None = None
    error_code: str | None = None
    error_message: str | None = None
    uncertain: bool = False
    notes: str | None = None


def utc_now_iso() -> str:
    """Return the current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).isoformat()


def make_printer_id(name: str) -> str:
    """Return a deterministic opaque identifier derived from the printer name."""
    return "prt_" + sha256(name.strip().lower().encode("utf-8")).hexdigest()[:12]
