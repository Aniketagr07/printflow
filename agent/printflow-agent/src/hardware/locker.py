"""Interface for ESP32 pickup-locker communication.

M0 Safety Note: This module defines contracts only. No serial connections,
GPIO toggles, or electrical actuation commands are issued in M0.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class LockerStatus:
    """Reported state of an individual locker compartment."""

    compartment_id: str
    is_closed: bool
    is_occupied: bool


class LockerController(ABC):
    """Contract for communicating with an ESP32 locker controller."""

    @abstractmethod
    def ping(self) -> bool:
        """Verify controller reachability without actuating hardware."""

    @abstractmethod
    def get_status(self, compartment_id: str) -> LockerStatus:
        """Query the sensor status of a locker compartment."""

    @abstractmethod
    def unlock(self, compartment_id: str, job_id: str) -> bool:
        """Request compartment unlock for a verified pickup (not implemented in M0)."""
