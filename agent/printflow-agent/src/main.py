"""M0 entry point for the PrintFlow Windows print agent."""

from __future__ import annotations

import sys

from src.config import load_settings
from src.logging_config import configure_logging
from src.monitoring.health import build_health_report


def main() -> int:
    """Load settings, configure structured logging, report readiness, and exit 0."""
    settings = load_settings()
    logger = configure_logging(settings.log_level)
    report = build_health_report(settings)

    logger.info(
        "PrintFlow Agent M0 foundation initialized; no printing or service install performed.",
        extra=report.to_dict(),
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
