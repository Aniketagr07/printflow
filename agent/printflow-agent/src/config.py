"""Pydantic-based configuration for the PrintFlow print agent."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

LogLevel = Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]
EnvironmentName = Literal["development", "staging", "production", "test"]


class AgentSettings(BaseSettings):
    """Runtime settings loaded from environment variables or a local .env file."""

    model_config = SettingsConfigDict(
        env_prefix="PRINTFLOW_",
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    env: EnvironmentName = Field(
        default="development",
        description="Deployment environment name.",
    )
    shop_id: str = Field(
        default="shop-local",
        min_length=1,
        description="Identifier of the print shop owning this station.",
    )
    station_id: str = Field(
        default="station-local",
        min_length=1,
        description="Unique identifier of this print station.",
    )
    api_base_url: str = Field(
        default="http://127.0.0.1:8787",
        min_length=1,
        description="Base URL of the PrintFlow backend API.",
    )
    sqlite_path: str = Field(
        default="data/printflow_ledger.db",
        min_length=1,
        description="Filesystem path for the local SQLite job ledger.",
    )
    log_level: LogLevel = Field(
        default="INFO",
        description="Structured logging threshold.",
    )
    poll_interval_seconds: float = Field(
        default=5.0,
        gt=0,
        le=3600,
        description="Polling interval in seconds for cloud job checks.",
    )
    max_pdf_size_bytes: int = Field(
        default=5 * 1024 * 1024,
        gt=0,
        description="Maximum allowed PDF file size in bytes (default: 5 MiB; override for local dev).",
    )
    max_pdf_pages: int = Field(
        default=500,
        gt=0,
        description="Maximum allowed page count for a single PDF document.",
    )
    stale_job_timeout_seconds: int = Field(
        default=300,
        gt=0,
        description="Seconds after which an in-flight SUBMITTING job is marked UNKNOWN.",
    )
    default_printer_name: str | None = Field(
        default=None,
        description="Optional explicit default printer override for this station.",
    )
    printer_mode: Literal["SIMULATED", "WINDOWS"] = Field(
        default="SIMULATED",
        description="Spooler backend mode: SIMULATED (default safe) or WINDOWS (explicit opt-in).",
    )
    simulator_state_path: str = Field(
        default="data/simulator_state.json",
        min_length=1,
        description="Persistent local state file for M7.1 virtual printers and simulated job history.",
    )
    simulator_speed_multiplier: float = Field(
        default=100.0,
        ge=0.0,
        description="Speed multiplier for simulated page printing (0 = instant deterministic).",
    )
    locker_state_path: str = Field(
        default="data/locker_state.json",
        min_length=1,
        description="Persistent local state file for M7.2 virtual locker simulator.",
    )

    @field_validator("api_base_url")
    @classmethod
    def validate_api_base_url(cls, value: str) -> str:
        normalized = value.strip().rstrip("/")
        if not normalized.startswith(("http://", "https://")):
            raise ValueError("api_base_url must start with http:// or https://")
        return normalized

    @field_validator("log_level", mode="before")
    @classmethod
    def normalize_log_level(cls, value: object) -> object:
        if isinstance(value, str):
            return value.upper()
        return value

    @field_validator("env", mode="before")
    @classmethod
    def normalize_env(cls, value: object) -> object:
        if isinstance(value, str):
            return value.lower()
        return value


def load_settings() -> AgentSettings:
    """Load and validate agent settings from the environment."""
    return AgentSettings()
