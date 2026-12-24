"""Placeholder interface for a future pywin32 Windows Service wrapper.

M0 Safety Note: Do NOT install, register, or start a Windows Service in M0.
A future milestone will wrap the agent runtime loop in a pywin32
``win32serviceutil.ServiceFramework`` subclass.
"""

from __future__ import annotations

from abc import ABC, abstractmethod


class WindowsServicePlaceholder(ABC):
    """Documents the lifecycle hooks for the future Windows Service host."""

    service_name: str = "PrintFlowAgent"
    service_display_name: str = "PrintFlow Print Agent"

    @abstractmethod
    def on_start(self) -> None:
        """Initialize configuration, logging, ledger, and worker loop."""

    @abstractmethod
    def on_stop(self) -> None:
        """Signal graceful shutdown and wait for in-flight work to settle."""
