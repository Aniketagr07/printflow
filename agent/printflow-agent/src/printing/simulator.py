"""M7.1 Advanced Printer Simulator for PrintFlow.

Safety invariants:
- Default local/test adapter is ALWAYS ``SIMULATED``.
- NEVER imports ``win32print`` or ``win32api`` and NEVER sends jobs to a
  physical Windows printer.
- All simulated completions explicitly record ``completion_mode = "SIMULATED"``
  and state: ``"Simulation completed — no physical pages were printed."``
- Fault injection is deterministic (NO random failures by default).
- Persists virtual printer state and job history locally without modifying
  historical D1/SQLite migrations 0001–0006.
"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum
from hashlib import sha256
from pathlib import Path
from typing import Any

from pypdf import PdfReader

from src.printing.models import (
    DiscoveredPrinter,
    PrinterStatus,
    PrintSettings,
    SpoolerJobInfo,
    SpoolerJobState,
    SpoolerSubmissionResult,
    utc_now_iso,
)
from src.printing.spooler import PrintSpoolerAdapter

SIMULATION_COMPLETION_MESSAGE = "Simulation completed — no physical pages were printed."


class PrinterMode(str, Enum):
    SIMULATED = "SIMULATED"
    WINDOWS = "WINDOWS"


class FaultType(str, Enum):
    NONE = "NONE"
    OFFLINE = "OFFLINE"
    PAPER_OUT = "PAPER_OUT"
    PAPER_JAM = "PAPER_JAM"
    LOW_TONER = "LOW_TONER"
    BUSY = "BUSY"
    QUEUE_FULL = "QUEUE_FULL"
    NETWORK_INTERRUPTION = "NETWORK_INTERRUPTION"
    PRINT_FAILURE = "PRINT_FAILURE"


class SimulatorSafetyError(RuntimeError):
    """Raised if simulator safety invariants would be violated."""


@dataclass
class VirtualPrinterProfile:
    printer_id: str
    name: str
    supported_paper_sizes: tuple[str, ...] = ("A4",)
    supports_color: bool = False
    supports_duplex: bool = False
    status: PrinterStatus = PrinterStatus.ONLINE
    is_default: bool = False
    paused: bool = False
    low_toner: bool = False
    speed_pages_per_second: float = 1.0
    queue_capacity: int = 10
    fault: FaultType = FaultType.NONE
    last_seen_at: str = field(default_factory=utc_now_iso)

    @property
    def is_available(self) -> bool:
        return (
            self.status == PrinterStatus.ONLINE
            and not self.paused
            and self.fault
            not in {
                FaultType.OFFLINE,
                FaultType.PAPER_OUT,
                FaultType.PAPER_JAM,
                FaultType.BUSY,
                FaultType.QUEUE_FULL,
                FaultType.NETWORK_INTERRUPTION,
                FaultType.PRINT_FAILURE,
            }
        )

    def to_discovered_printer(self) -> DiscoveredPrinter:
        effective_status = (
            PrinterStatus.OFFLINE
            if self.fault == FaultType.OFFLINE or self.status == PrinterStatus.OFFLINE
            else PrinterStatus.PAUSED
            if self.paused
            else PrinterStatus.ERROR
            if self.fault
            in {
                FaultType.PAPER_OUT,
                FaultType.PAPER_JAM,
                FaultType.PRINT_FAILURE,
                FaultType.NETWORK_INTERRUPTION,
            }
            else self.status
        )
        return DiscoveredPrinter(
            printer_id=self.printer_id,
            name=self.name,
            is_default=self.is_default,
            status=effective_status,
            is_available=self.is_available,
            supports_color=self.supports_color,
            supports_duplex=self.supports_duplex,
            supported_paper_sizes=self.supported_paper_sizes,
            last_seen_at=self.last_seen_at,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "printer_id": self.printer_id,
            "name": self.name,
            "supported_paper_sizes": list(self.supported_paper_sizes),
            "supports_color": self.supports_color,
            "supports_duplex": self.supports_duplex,
            "status": self.status.value,
            "is_default": self.is_default,
            "paused": self.paused,
            "low_toner": self.low_toner,
            "speed_pages_per_second": self.speed_pages_per_second,
            "queue_capacity": self.queue_capacity,
            "fault": self.fault.value,
            "is_available": self.is_available,
            "last_seen_at": self.last_seen_at,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> VirtualPrinterProfile:
        return cls(
            printer_id=str(raw["printer_id"]),
            name=str(raw["name"]),
            supported_paper_sizes=tuple(str(s).upper() for s in raw.get("supported_paper_sizes", ["A4"])),
            supports_color=bool(raw.get("supports_color", False)),
            supports_duplex=bool(raw.get("supports_duplex", False)),
            status=PrinterStatus(str(raw.get("status", "ONLINE"))),
            is_default=bool(raw.get("is_default", False)),
            paused=bool(raw.get("paused", False)),
            low_toner=bool(raw.get("low_toner", False)),
            speed_pages_per_second=max(0.01, float(raw.get("speed_pages_per_second", 1.0))),
            queue_capacity=max(1, int(raw.get("queue_capacity", 10))),
            fault=FaultType(str(raw.get("fault", "NONE"))),
            last_seen_at=str(raw.get("last_seen_at") or utc_now_iso()),
        )


def build_default_virtual_printers() -> list[VirtualPrinterProfile]:
    """Default M7.1 virtual printer profiles (A, B, C)."""
    return [
        VirtualPrinterProfile(
            printer_id="vprt_bw_laser_a",
            name="Printer A — B&W Laser (Simulated)",
            supported_paper_sizes=("A4",),
            supports_color=False,
            supports_duplex=True,
            status=PrinterStatus.ONLINE,
            is_default=True,
            speed_pages_per_second=1.0,
            queue_capacity=10,
        ),
        VirtualPrinterProfile(
            printer_id="vprt_color_inkjet_b",
            name="Printer B — Colour Inkjet (Simulated)",
            supported_paper_sizes=("A4",),
            supports_color=True,
            supports_duplex=False,
            status=PrinterStatus.ONLINE,
            is_default=False,
            speed_pages_per_second=0.5,
            queue_capacity=8,
        ),
        VirtualPrinterProfile(
            printer_id="vprt_bw_basic_c",
            name="Printer C — B&W Basic (Simulated)",
            supported_paper_sizes=("A4",),
            supports_color=False,
            supports_duplex=False,
            status=PrinterStatus.ONLINE,
            is_default=False,
            speed_pages_per_second=0.8,
            queue_capacity=6,
        ),
    ]


@dataclass
class SimulatedJobRecord:
    spooler_job_id: str
    job_id: str
    printer_id: str
    printer_name: str
    document_name: str
    document_sha256: str
    page_count: int
    settings: dict[str, Any]
    state: SpoolerJobState
    completion_mode: str = "SIMULATED"
    pages_printed: int = 0
    started_at: str = field(default_factory=utc_now_iso)
    completed_at: str | None = None
    fault: str | None = None
    error_code: str | None = None
    error_message: str | None = None
    notes: str | None = None

    def to_spooler_info(self) -> SpoolerJobInfo:
        return SpoolerJobInfo(
            spooler_job_id=self.spooler_job_id,
            printer_name=self.printer_name,
            document_name=self.document_name,
            state=self.state,
            pages_printed=self.pages_printed,
            total_pages=self.page_count,
            raw_status=f"{self.completion_mode}:{self.state.value}",
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "spooler_job_id": self.spooler_job_id,
            "job_id": self.job_id,
            "printer_id": self.printer_id,
            "printer_name": self.printer_name,
            "document_name": self.document_name,
            "document_sha256": self.document_sha256,
            "page_count": self.page_count,
            "settings": self.settings,
            "state": self.state.value,
            "completion_mode": self.completion_mode,
            "pages_printed": self.pages_printed,
            "started_at": self.started_at,
            "completed_at": self.completed_at,
            "fault": self.fault,
            "error_code": self.error_code,
            "error_message": self.error_message,
            "notes": self.notes,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> SimulatedJobRecord:
        return cls(
            spooler_job_id=str(raw["spooler_job_id"]),
            job_id=str(raw["job_id"]),
            printer_id=str(raw["printer_id"]),
            printer_name=str(raw["printer_name"]),
            document_name=str(raw["document_name"]),
            document_sha256=str(raw["document_sha256"]),
            page_count=int(raw["page_count"]),
            settings=dict(raw.get("settings", {})),
            state=SpoolerJobState(str(raw["state"])),
            completion_mode="SIMULATED",
            pages_printed=int(raw.get("pages_printed", 0)),
            started_at=str(raw["started_at"]),
            completed_at=str(raw["completed_at"]) if raw.get("completed_at") else None,
            fault=str(raw["fault"]) if raw.get("fault") else None,
            error_code=str(raw["error_code"]) if raw.get("error_code") else None,
            error_message=str(raw["error_message"]) if raw.get("error_message") else None,
            notes=str(raw["notes"]) if raw.get("notes") else None,
        )


class VirtualPrinterRegistry:
    """Configurable, persistable registry of virtual printers and job history."""

    def __init__(
        self,
        printers: list[VirtualPrinterProfile] | None = None,
        *,
        state_path: Path | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self.state_path = Path(state_path) if state_path is not None else None
        self._printers: dict[str, VirtualPrinterProfile] = {}
        self._jobs: dict[str, SimulatedJobRecord] = {}
        self._job_order: list[str] = []

        if self.state_path is not None and self.state_path.is_file():
            self.load()
        else:
            for profile in printers if printers is not None else build_default_virtual_printers():
                self._printers[profile.printer_id] = profile

    def save(self) -> None:
        if self.state_path is None:
            return
        with self._lock:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.state_path.with_suffix(".tmp")
            payload = {
                "printers": [p.to_dict() for p in self._printers.values()],
                "jobs": [self._jobs[jid].to_dict() for jid in self._job_order if jid in self._jobs],
            }
            tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            os.replace(tmp, self.state_path)

    def load(self) -> None:
        if self.state_path is None or not self.state_path.is_file():
            return
        with self._lock:
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
            self._printers = {}
            for p_raw in raw.get("printers", []):
                profile = VirtualPrinterProfile.from_dict(p_raw)
                self._printers[profile.printer_id] = profile
            if not self._printers:
                for profile in build_default_virtual_printers():
                    self._printers[profile.printer_id] = profile
            self._jobs = {}
            self._job_order = []
            for j_raw in raw.get("jobs", []):
                rec = SimulatedJobRecord.from_dict(j_raw)
                self._jobs[rec.spooler_job_id] = rec
                self._job_order.append(rec.spooler_job_id)

    def list_printers(self) -> list[VirtualPrinterProfile]:
        with self._lock:
            return list(self._printers.values())

    def to_discovered_printers(self) -> list[DiscoveredPrinter]:
        return [p.to_discovered_printer() for p in self.list_printers()]

    def find_printer(self, name_or_id: str) -> VirtualPrinterProfile | None:
        needle = name_or_id.strip().lower()
        with self._lock:
            for profile in self._printers.values():
                if (
                    profile.printer_id.lower() == needle
                    or profile.name.lower() == needle
                ):
                    return profile
        return None

    def _require(self, printer_id_or_name: str) -> VirtualPrinterProfile:
        profile = self.find_printer(printer_id_or_name)
        if profile is None:
            raise KeyError(f"Unknown virtual printer: {printer_id_or_name}")
        return profile

    def pause(self, printer_id_or_name: str) -> VirtualPrinterProfile:
        with self._lock:
            p = self._require(printer_id_or_name)
            p.paused = True
            p.last_seen_at = utc_now_iso()
            self.save()
            return p

    def resume(self, printer_id_or_name: str) -> VirtualPrinterProfile:
        with self._lock:
            p = self._require(printer_id_or_name)
            p.paused = False
            p.last_seen_at = utc_now_iso()
            self.save()
            return p

    def set_offline(self, printer_id_or_name: str) -> VirtualPrinterProfile:
        with self._lock:
            p = self._require(printer_id_or_name)
            p.status = PrinterStatus.OFFLINE
            p.fault = FaultType.OFFLINE
            p.last_seen_at = utc_now_iso()
            self.save()
            return p

    def set_online(self, printer_id_or_name: str) -> VirtualPrinterProfile:
        with self._lock:
            p = self._require(printer_id_or_name)
            p.status = PrinterStatus.ONLINE
            if p.fault == FaultType.OFFLINE:
                p.fault = FaultType.NONE
            p.last_seen_at = utc_now_iso()
            self.save()
            return p

    def set_fault(self, printer_id_or_name: str, fault: FaultType) -> VirtualPrinterProfile:
        with self._lock:
            p = self._require(printer_id_or_name)
            p.fault = fault
            if fault == FaultType.LOW_TONER:
                p.low_toner = True
            elif fault == FaultType.OFFLINE:
                p.status = PrinterStatus.OFFLINE
            p.last_seen_at = utc_now_iso()
            self.save()
            return p

    def clear_fault(self, printer_id_or_name: str) -> VirtualPrinterProfile:
        with self._lock:
            p = self._require(printer_id_or_name)
            p.fault = FaultType.NONE
            p.low_toner = False
            p.status = PrinterStatus.ONLINE
            p.last_seen_at = utc_now_iso()
            self.save()
            return p

    def set_speed(self, printer_id_or_name: str, pages_per_second: float) -> VirtualPrinterProfile:
        with self._lock:
            p = self._require(printer_id_or_name)
            p.speed_pages_per_second = max(0.01, float(pages_per_second))
            p.last_seen_at = utc_now_iso()
            self.save()
            return p

    def record_job(self, record: SimulatedJobRecord) -> None:
        with self._lock:
            if record.spooler_job_id not in self._jobs:
                self._job_order.append(record.spooler_job_id)
            self._jobs[record.spooler_job_id] = record
            self.save()

    def get_job(self, spooler_job_id: str) -> SimulatedJobRecord | None:
        with self._lock:
            return self._jobs.get(spooler_job_id)

    def find_job_by_print_id(self, job_id: str) -> SimulatedJobRecord | None:
        with self._lock:
            for rec in self._jobs.values():
                if rec.job_id == job_id:
                    return rec
        return None

    def list_job_records(self, printer_id: str | None = None) -> list[SimulatedJobRecord]:
        with self._lock:
            items = [self._jobs[jid] for jid in self._job_order if jid in self._jobs]
            if printer_id:
                items = [j for j in items if j.printer_id == printer_id]
            return items

    def active_job_count(self, printer_id: str) -> int:
        active_states = {
            SpoolerJobState.QUEUED,
            SpoolerJobState.SPOOLING,
            SpoolerJobState.SUBMITTED,
            SpoolerJobState.PRINTING,
        }
        return sum(1 for j in self.list_job_records(printer_id) if j.state in active_states)


class SimulatedPrinterDiscoveryService:
    """Drop-in discovery adapter returning virtual printer profiles."""

    def __init__(self, registry: VirtualPrinterRegistry) -> None:
        self.registry = registry

    def list_printers(self) -> list[DiscoveredPrinter]:
        return self.registry.to_discovered_printers()

    def health_check(self) -> dict[str, Any]:
        printers = self.list_printers()
        return {
            "mode": PrinterMode.SIMULATED.value,
            "total": len(printers),
            "available": sum(1 for p in printers if p.is_available),
        }


class SimulatedSpoolerAdapter(PrintSpoolerAdapter):
    """Deterministic, zero-hardware printer simulator conforming to PrintSpoolerAdapter."""

    def __init__(
        self,
        registry: VirtualPrinterRegistry | None = None,
        *,
        speed_multiplier: float = 0.0,
        sleep_fn: Callable[[float], None] = time.sleep,
        allow_physical_fallback: bool = False,
    ) -> None:
        if allow_physical_fallback:
            raise SimulatorSafetyError(
                "SimulatedSpoolerAdapter refuses to enable physical Windows spooler fallback."
            )
        self.registry = registry if registry is not None else VirtualPrinterRegistry()
        self.speed_multiplier = max(0.0, float(speed_multiplier))
        self._sleep = sleep_fn
        self._lock = threading.RLock()
        self._cancelled_ids: set[str] = set()
        self._mode = PrinterMode.SIMULATED

    @property
    def mode(self) -> PrinterMode:
        return self._mode

    def cancel_job(self, printer_name: str, spooler_job_id: str) -> bool:
        """Cancel a queued or printing simulated job deterministically."""
        with self._lock:
            self._cancelled_ids.add(spooler_job_id)
            rec = self.registry.get_job(spooler_job_id)
            if rec is None:
                return False
            if rec.state in {SpoolerJobState.COMPLETED, SpoolerJobState.FAILED}:
                return False
            rec.state = SpoolerJobState.CANCELLED
            rec.completed_at = utc_now_iso()
            rec.notes = "Simulated job cancelled before physical completion."
            self.registry.record_job(rec)
            return True

    def submit_pdf(
        self,
        printer_name: str,
        pdf_path: Path,
        settings: PrintSettings,
        job_id: str,
        *,
        expected_sha256: str | None = None,
        expected_page_count: int | None = None,
    ) -> SpoolerSubmissionResult:
        """Execute a deterministic simulated print job (NEVER touches physical printers)."""
        # Idempotency guard: reject duplicate simulated dispatch for same job_id.
        existing = self.registry.find_job_by_print_id(job_id)
        if existing is not None:
            return SpoolerSubmissionResult(
                accepted=False,
                spooler_job_id=existing.spooler_job_id,
                error_code="DUPLICATE_SIMULATED_JOB",
                error_message=f"Simulated job already recorded for {job_id}.",
                notes="completion_mode=SIMULATED",
            )

        profile = self.registry.find_printer(printer_name)
        if profile is None:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="PRINTER_NOT_FOUND",
                error_message=f"Virtual printer '{printer_name}' not found.",
            )

        resolved_path = Path(pdf_path)
        if not resolved_path.is_file():
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="FILE_NOT_FOUND",
                error_message="Document does not exist in local cache.",
            )

        raw = resolved_path.read_bytes()
        if not raw:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="EMPTY_FILE",
                error_message="Cached document is empty.",
            )

        actual_sha = sha256(raw).hexdigest().lower()
        if expected_sha256 and actual_sha != expected_sha256.strip().lower():
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="SHA256_MISMATCH",
                error_message="Document SHA-256 does not match expected authoritative digest.",
            )

        try:
            page_count = len(PdfReader(str(resolved_path)).pages)
        except Exception as exc:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="INVALID_PDF",
                error_message=f"Could not inspect PDF pages: {exc}",
            )

        if expected_page_count is not None and page_count != expected_page_count:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="PAGE_COUNT_MISMATCH",
                error_message=(
                    f"PDF page count ({page_count}) does not match expected ({expected_page_count})."
                ),
            )

        # Capability checks
        if settings.paper_size.upper() not in profile.supported_paper_sizes:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="UNSUPPORTED_PAPER_SIZE",
                error_message=f"Paper size '{settings.paper_size}' unsupported by {profile.name}.",
            )
        if settings.color and not profile.supports_color:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="UNSUPPORTED_COLOR_MODE",
                error_message=f"Colour printing unsupported by {profile.name}.",
            )
        if settings.duplex and not profile.supports_duplex:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="UNSUPPORTED_DUPLEX",
                error_message=f"Duplex printing unsupported by {profile.name}.",
            )

        # Availability & queue capacity checks
        if profile.paused:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="PRINTER_PAUSED",
                error_message=f"Virtual printer '{profile.name}' is paused.",
            )

        if profile.fault == FaultType.OFFLINE or profile.status == PrinterStatus.OFFLINE:
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="PRINTER_OFFLINE",
                error_message=f"Virtual printer '{profile.name}' is offline.",
            )

        if (
            profile.fault == FaultType.QUEUE_FULL
            or self.registry.active_job_count(profile.printer_id) >= profile.queue_capacity
        ):
            return SpoolerSubmissionResult(
                accepted=False,
                error_code="QUEUE_FULL",
                error_message=f"Queue for '{profile.name}' is full (capacity {profile.queue_capacity}).",
            )

        spooler_job_id = f"sim_{uuid.uuid4().hex[:12]}"
        started_at = utc_now_iso()
        rec = SimulatedJobRecord(
            spooler_job_id=spooler_job_id,
            job_id=job_id,
            printer_id=profile.printer_id,
            printer_name=profile.name,
            document_name=resolved_path.name,
            document_sha256=actual_sha,
            page_count=page_count,
            settings=settings.to_dict(),
            state=SpoolerJobState.QUEUED,
            completion_mode="SIMULATED",
            started_at=started_at,
        )
        self.registry.record_job(rec)

        # Pre-print deterministic faults
        if profile.fault in {
            FaultType.PAPER_OUT,
            FaultType.BUSY,
            FaultType.NETWORK_INTERRUPTION,
        }:
            rec.state = SpoolerJobState.FAILED
            rec.fault = profile.fault.value
            rec.error_code = profile.fault.value
            rec.error_message = f"Simulated fault: {profile.fault.value}"
            rec.completed_at = utc_now_iso()
            self.registry.record_job(rec)
            return SpoolerSubmissionResult(
                accepted=False,
                spooler_job_id=spooler_job_id,
                submitted_at=started_at,
                error_code=profile.fault.value,
                error_message=rec.error_message,
                uncertain=profile.fault == FaultType.NETWORK_INTERRUPTION,
                notes="completion_mode=SIMULATED",
            )

        if spooler_job_id in self._cancelled_ids:
            rec.state = SpoolerJobState.CANCELLED
            rec.completed_at = utc_now_iso()
            self.registry.record_job(rec)
            return SpoolerSubmissionResult(
                accepted=False,
                spooler_job_id=spooler_job_id,
                submitted_at=started_at,
                error_code="JOB_CANCELLED",
                error_message="Simulated job was cancelled before printing.",
            )

        # Begin simulated printing
        rec.state = SpoolerJobState.PRINTING
        self.registry.record_job(rec)

        total_sides = page_count * settings.copies
        per_page_delay = (
            (1.0 / profile.speed_pages_per_second) / self.speed_multiplier
            if self.speed_multiplier > 0
            else 0.0
        )

        for printed in range(1, total_sides + 1):
            if spooler_job_id in self._cancelled_ids:
                rec.state = SpoolerJobState.CANCELLED
                rec.completed_at = utc_now_iso()
                rec.notes = "Simulated job cancelled during printing."
                self.registry.record_job(rec)
                return SpoolerSubmissionResult(
                    accepted=False,
                    spooler_job_id=spooler_job_id,
                    submitted_at=started_at,
                    error_code="JOB_CANCELLED",
                    error_message=rec.notes,
                )
            if profile.fault in {FaultType.PAPER_JAM, FaultType.PRINT_FAILURE}:
                rec.state = SpoolerJobState.FAILED
                rec.fault = profile.fault.value
                rec.error_code = profile.fault.value
                rec.error_message = f"Simulated mid-job fault: {profile.fault.value}"
                rec.completed_at = utc_now_iso()
                self.registry.record_job(rec)
                return SpoolerSubmissionResult(
                    accepted=False,
                    spooler_job_id=spooler_job_id,
                    submitted_at=started_at,
                    error_code=profile.fault.value,
                    error_message=rec.error_message,
                    uncertain=profile.fault == FaultType.PAPER_JAM,
                    notes="completion_mode=SIMULATED",
                )
            if per_page_delay > 0:
                self._sleep(per_page_delay)
            rec.pages_printed = printed

        rec.state = SpoolerJobState.COMPLETED
        rec.completed_at = utc_now_iso()
        warnings = ["LOW_TONER_WARNING"] if profile.low_toner else []
        rec.notes = (
            f"{SIMULATION_COMPLETION_MESSAGE} "
            f"(completion_mode=SIMULATED{', warnings=' + ','.join(warnings) if warnings else ''})"
        )
        self.registry.record_job(rec)

        return SpoolerSubmissionResult(
            accepted=True,
            spooler_job_id=spooler_job_id,
            submitted_at=started_at,
            uncertain=False,
            notes=rec.notes,
        )

    def get_job_status(
        self,
        printer_name: str,
        spooler_job_id: str,
    ) -> SpoolerJobInfo | None:
        rec = self.registry.get_job(spooler_job_id)
        return rec.to_spooler_info() if rec is not None else None

    def list_jobs(self, printer_name: str) -> list[SpoolerJobInfo]:
        profile = self.registry.find_printer(printer_name)
        if profile is None:
            return []
        return [j.to_spooler_info() for j in self.registry.list_job_records(profile.printer_id)]


def create_spooler_adapter(
    mode: PrinterMode | str,
    *,
    registry: VirtualPrinterRegistry | None = None,
    speed_multiplier: float = 0.0,
) -> PrintSpoolerAdapter:
    """Explicit mode factory: defaults to SIMULATED; requires explicit WINDOWS opt-in."""
    normalized = mode.value if isinstance(mode, PrinterMode) else str(mode).strip().upper()
    if normalized == PrinterMode.SIMULATED.value:
        return SimulatedSpoolerAdapter(registry=registry, speed_multiplier=speed_multiplier)
    if normalized == PrinterMode.WINDOWS.value:
        from src.printing.spooler import PyWin32SpoolerAdapter

        return PyWin32SpoolerAdapter()
    raise ValueError(f"Unsupported printer mode '{mode}'. Use 'SIMULATED' or 'WINDOWS'.")
