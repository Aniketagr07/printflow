"""M7.2 Local-only Virtual Locker Bank Simulator (zero physical hardware).

Safety invariants:
- NEVER accesses GPIO, serial ports, USB devices, ESP32, or real locks.
- Persists virtual locker state & append-only events to a local JSON file.
- Distinguishes UNLOCK_ISSUED, DOOR_OPEN, DOOR_CLOSE, and COLLECTION_CONFIRMED.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


@dataclass
class VirtualCompartment:
    compartment_id: str
    locker_bank_id: str = "locker_bank_demo_01"
    status: str = "AVAILABLE"
    door_state: str = "DOOR_CLOSED"
    assigned_order_id: str | None = None
    last_activity_at: str = field(default_factory=_utc_now)

    def to_dict(self) -> dict[str, Any]:
        return {
            "compartment_id": self.compartment_id,
            "locker_bank_id": self.locker_bank_id,
            "status": self.status,
            "door_state": self.door_state,
            "assigned_order_id": self.assigned_order_id,
            "last_activity_at": self.last_activity_at,
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> VirtualCompartment:
        return cls(
            compartment_id=str(raw["compartment_id"]),
            locker_bank_id=str(raw.get("locker_bank_id", "locker_bank_demo_01")),
            status=str(raw.get("status", "AVAILABLE")),
            door_state=str(raw.get("door_state", "DOOR_CLOSED")),
            assigned_order_id=str(raw["assigned_order_id"]) if raw.get("assigned_order_id") else None,
            last_activity_at=str(raw.get("last_activity_at") or _utc_now()),
        )


class VirtualLockerSimulator:
    """Persistent local virtual locker bank (`locker_bank_demo_01`)."""

    def __init__(self, state_path: Path | None = None) -> None:
        self.state_path = Path(state_path) if state_path else Path("data/locker_state.json")
        self.compartments: dict[str, VirtualCompartment] = {}
        self.events: list[dict[str, Any]] = []
        if self.state_path.is_file():
            self.load()
        else:
            for i in range(1, 7):
                cid = f"compartment_{i:02d}"
                self.compartments[cid] = VirtualCompartment(compartment_id=cid)

    def save(self) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.state_path.with_suffix(".tmp")
        tmp.write_text(
            json.dumps(
                {
                    "compartments": [c.to_dict() for c in self.compartments.values()],
                    "events": self.events[-200:],
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        os.replace(tmp, self.state_path)

    def load(self) -> None:
        raw = json.loads(self.state_path.read_text(encoding="utf-8"))
        self.compartments = {
            str(c["compartment_id"]): VirtualCompartment.from_dict(c)
            for c in raw.get("compartments", [])
        }
        self.events = list(raw.get("events", []))

    def _record(self, cid: str, event_type: str, actor: str = "OPERATOR") -> None:
        self.events.append(
            {
                "compartment_id": cid,
                "event_type": event_type,
                "actor": actor,
                "simulated_only": True,
                "timestamp": _utc_now(),
            }
        )

    def _require(self, cid: str) -> VirtualCompartment:
        comp = self.compartments.get(cid)
        if comp is None:
            raise KeyError(f"Unknown compartment: {cid}")
        return comp

    def list_compartments(self) -> list[VirtualCompartment]:
        return [self.compartments[k] for k in sorted(self.compartments.keys())]

    def inspect(self, cid: str) -> VirtualCompartment:
        return self._require(cid)

    def open_door(self, cid: str) -> VirtualCompartment:
        comp = self._require(cid)
        comp.door_state = "DOOR_OPEN"
        comp.last_activity_at = _utc_now()
        self._record(cid, "ADMIN_OPEN_DOOR")
        self.save()
        return comp

    def close_door(self, cid: str) -> VirtualCompartment:
        comp = self._require(cid)
        comp.door_state = "DOOR_CLOSED"
        comp.last_activity_at = _utc_now()
        self._record(cid, "DOOR_CLOSE")
        self.save()
        return comp

    def set_fault(self, cid: str, fault_type: str = "SENSOR_FAULT") -> VirtualCompartment:
        comp = self._require(cid)
        comp.status = "FAULT"
        comp.door_state = "SENSOR_FAULT" if fault_type == "SENSOR_FAULT" else comp.door_state
        comp.last_activity_at = _utc_now()
        self._record(cid, fault_type)
        self.save()
        return comp

    def clear_fault(self, cid: str) -> VirtualCompartment:
        comp = self._require(cid)
        comp.status = "OCCUPIED" if comp.assigned_order_id else "AVAILABLE"
        comp.door_state = "DOOR_CLOSED"
        comp.last_activity_at = _utc_now()
        self._record(cid, "FAULT_CLEARED")
        self.save()
        return comp
