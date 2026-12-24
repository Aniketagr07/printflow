"""Local SQLite job ledger interface and minimal schema initialization stub."""

from __future__ import annotations

import sqlite3
from abc import ABC, abstractmethod
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS print_jobs (
    job_id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    checksum_sha256 TEXT NOT NULL,
    state TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
"""


@dataclass(frozen=True, slots=True)
class LedgerRecord:
    """Single tracked print job entry for crash recovery and deduplication."""

    job_id: str
    document_id: str
    checksum_sha256: str
    state: str
    attempt_count: int = 0


class JobLedger(ABC):
    """Contract for durable local job state tracking."""

    @abstractmethod
    def initialize(self) -> None:
        """Create required ledger tables if they do not already exist."""

    @abstractmethod
    def get_job(self, job_id: str) -> LedgerRecord | None:
        """Look up a previously recorded job to prevent duplicate printing."""

    @abstractmethod
    def record_job(self, record: LedgerRecord) -> None:
        """Persist or update a job state transition."""


class SQLiteJobLedgerStub(JobLedger):
    """Minimal SQLite schema initializer stub for M0 foundation checks."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)

    def initialize(self) -> None:
        """Initialize the SQLite database file and minimal schema."""
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.executescript(SCHEMA_SQL)
            conn.commit()

    def get_job(self, job_id: str) -> LedgerRecord | None:
        """Placeholder lookup returning None until full ledger queries land."""
        raise NotImplementedError("Ledger query logic is deferred past M0.")

    def record_job(self, record: LedgerRecord) -> None:
        """Placeholder persistence method deferred past M0."""
        raise NotImplementedError("Ledger write logic is deferred past M0.")
