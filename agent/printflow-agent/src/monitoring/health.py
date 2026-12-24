"""Health/status reporting for the PrintFlow Windows print agent."""

from __future__ import annotations

import platform
from dataclasses import asdict, dataclass
from typing import Any

from src import __version__
from src.config import AgentSettings


@dataclass(frozen=True, slots=True)
class HealthReport:
    """Snapshot of agent metadata and M0 component interface readiness."""

    status: str
    agent_version: str
    environment: str
    shop_id: str
    station_id: str
    python_version: str
    platform: str
    components: dict[str, str]

    def to_dict(self) -> dict[str, Any]:
        """Return a JSON-serializable representation of the health report."""
        return asdict(self)


def build_health_report(settings: AgentSettings) -> HealthReport:
    """Construct the M0 health and interface readiness report."""
    components = {
        "cloud_client": "interface_ready",
        "document_converter": "interface_ready",
        "printer_backend": "interface_ready_no_real_printing",
        "locker_controller": "interface_ready_no_hardware_io",
        "job_ledger": "schema_stub_ready",
        "security_crypto": "interface_ready",
        "windows_service": "placeholder_not_installed",
    }
    return HealthReport(
        status="ok",
        agent_version=__version__,
        environment=settings.env,
        shop_id=settings.shop_id,
        station_id=settings.station_id,
        python_version=platform.python_version(),
        platform=platform.platform(),
        components=components,
    )
