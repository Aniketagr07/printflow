"""Abstract interface for PrintFlow backend API communication (M0)."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True, slots=True)
class StationRegistration:
    """Registration payload sent when a station joins the backend."""

    shop_id: str
    station_id: str
    agent_version: str
    capabilities: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class HeartbeatPayload:
    """Periodic station health signal reported to the backend."""

    shop_id: str
    station_id: str
    status: str
    details: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class JobClaim:
    """Metadata returned when claiming a document/print job from the backend."""

    job_id: str
    document_id: str
    checksum_sha256: str
    copies: int = 1
    metadata: dict[str, Any] = field(default_factory=dict)


class CloudClient(ABC):
    """Contract for backend communication.

    Concrete HTTP/retry implementations belong to later milestones.
    """

    @abstractmethod
    def register(self, registration: StationRegistration) -> dict[str, Any]:
        """Register this print station with the PrintFlow backend."""

    @abstractmethod
    def heartbeat(self, payload: HeartbeatPayload) -> dict[str, Any]:
        """Send a station heartbeat to the PrintFlow backend."""

    @abstractmethod
    def fetch_config(self, shop_id: str, station_id: str) -> dict[str, Any]:
        """Retrieve remote station configuration."""

    @abstractmethod
    def claim_job(self, shop_id: str, station_id: str) -> JobClaim | None:
        """Atomically claim the next pending document/job, if available."""
