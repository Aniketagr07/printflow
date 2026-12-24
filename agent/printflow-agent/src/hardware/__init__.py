"""ESP32 locker controller interfaces (no electrical commands in M0)."""

from src.hardware.locker import LockerController, LockerStatus

__all__ = [
    "LockerController",
    "LockerStatus",
]
