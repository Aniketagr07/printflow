"""Foundation checks for settings, health report, logging, ledger stub, and imports."""

from __future__ import annotations

import importlib
import json
import logging
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from src import __version__
from src.config import AgentSettings
from src.logging_config import JsonFormatter
from src.main import main
from src.monitoring.health import build_health_report
from src.queue.ledger import SQLiteJobLedgerStub

REQUIRED_MODULES = [
    "src",
    "src.config",
    "src.logging_config",
    "src.main",
    "src.cloud",
    "src.cloud.client",
    "src.conversion",
    "src.conversion.converter",
    "src.printing",
    "src.printing.discovery",
    "src.hardware",
    "src.hardware.locker",
    "src.queue",
    "src.queue.ledger",
    "src.security",
    "src.security.crypto",
    "src.monitoring",
    "src.monitoring.health",
    "src.service",
    "src.service.windows_service",
]


class TestFoundation(unittest.TestCase):
    """M0 foundation verification suite (works with both pytest and unittest)."""

    def test_module_imports(self) -> None:
        for module_name in REQUIRED_MODULES:
            module = importlib.import_module(module_name)
            self.assertIsNotNone(module, f"Failed to import {module_name}")

    def test_settings_defaults(self) -> None:
        with patch.dict("os.environ", {}, clear=False):
            settings = AgentSettings(_env_file=None)
        self.assertEqual(settings.env, "development")
        self.assertEqual(settings.log_level, "INFO")
        self.assertGreater(settings.poll_interval_seconds, 0)
        self.assertTrue(settings.api_base_url.startswith(("http://", "https://")))
        self.assertTrue(settings.shop_id)
        self.assertTrue(settings.station_id)
        self.assertTrue(settings.sqlite_path)

    def test_settings_validation_rejects_bad_url(self) -> None:
        with self.assertRaises(ValueError):
            AgentSettings(_env_file=None, api_base_url="ftp://invalid-host")

    def test_health_report_structure(self) -> None:
        settings = AgentSettings(
            _env_file=None,
            env="test",
            shop_id="shop-1",
            station_id="station-1",
        )
        report = build_health_report(settings)
        payload = report.to_dict()

        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["agent_version"], __version__)
        self.assertEqual(payload["environment"], "test")
        self.assertEqual(payload["shop_id"], "shop-1")
        self.assertEqual(payload["station_id"], "station-1")
        self.assertIn("python_version", payload)
        self.assertIn("platform", payload)
        self.assertIn("printer_backend", payload["components"])
        self.assertIn("windows_service", payload["components"])

    def test_json_formatter_outputs_valid_json(self) -> None:
        formatter = JsonFormatter()
        record = logging.LogRecord(
            name="printflow.test",
            level=logging.INFO,
            pathname=__file__,
            lineno=1,
            msg="hello",
            args=(),
            exc_info=None,
        )
        record.component = "health"
        rendered = formatter.format(record)
        parsed = json.loads(rendered)
        self.assertEqual(parsed["level"], "INFO")
        self.assertEqual(parsed["message"], "hello")
        self.assertEqual(parsed["extra"]["component"], "health")

    def test_sqlite_ledger_stub_initializes_schema(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_dir:
            db_path = Path(tmp_dir) / "nested" / "ledger.db"
            ledger = SQLiteJobLedgerStub(db_path)
            ledger.initialize()
            self.assertTrue(db_path.exists())
            with closing(sqlite3.connect(db_path)) as conn:
                tables = {
                    row[0]
                    for row in conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    ).fetchall()
                }
            self.assertIn("print_jobs", tables)

    def test_main_exits_cleanly_with_zero(self) -> None:
        self.assertEqual(main(), 0)


if __name__ == "__main__":
    unittest.main()
