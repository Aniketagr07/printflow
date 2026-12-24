"""Durable local SQLite job ledger with strict state machine & crash recovery.

Guarantees:
- Idempotency keys are unique at the database constraint level.
- State transitions use atomic conditional SQL ``UPDATE ... WHERE state = ?``.
- In-flight ``SUBMITTING`` jobs left behind after a crash are transitioned to
  ``UNKNOWN`` by ``recover_stale_jobs()`` and are NEVER automatically retried.
- Physical printing is NOT exactly-once; uncertain outcomes require explicit
  operator reconciliation before any re-submission.
"""

from __future__ import annotations

import json
import sqlite3
from abc import ABC, abstractmethod
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from enum import Enum
from pathlib import Path
from typing import Any

from src.printing.models import PrintSettings, utc_now_iso

LEDGER_SCHEMA_VERSION = 1

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS print_jobs (
    job_id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    document_ref TEXT NOT NULL,
    document_sha256 TEXT NOT NULL,
    page_count INTEGER NOT NULL CHECK (page_count > 0),
    printer_name TEXT NOT NULL,
    print_settings_json TEXT NOT NULL,
    state TEXT NOT NULL,
    spooler_job_id TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    submitted_at TEXT,
    completed_at TEXT,
    failure_code TEXT,
    failure_message TEXT,
    reconciliation_note TEXT,
    reconciled_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_print_jobs_state ON print_jobs (state);
CREATE INDEX IF NOT EXISTS idx_print_jobs_created_at ON print_jobs (created_at);
CREATE INDEX IF NOT EXISTS idx_print_jobs_printer_name ON print_jobs (printer_name);
"""


class JobState(str, Enum):
    """Lifecycle states for a locally tracked print job."""

    VALIDATING = "VALIDATING"
    QUEUED = "QUEUED"
    SUBMITTING = "SUBMITTING"
    SUBMITTED = "SUBMITTED"
    SPOOLING = "SPOOLING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"
    CANCELLED = "CANCELLED"
    UNKNOWN = "UNKNOWN"


VALID_TRANSITIONS: dict[JobState, frozenset[JobState]] = {
    JobState.VALIDATING: frozenset(
        {JobState.QUEUED, JobState.FAILED, JobState.CANCELLED}
    ),
    JobState.QUEUED: frozenset(
        {JobState.SUBMITTING, JobState.FAILED, JobState.CANCELLED}
    ),
    JobState.SUBMITTING: frozenset(
        {JobState.SUBMITTED, JobState.FAILED, JobState.UNKNOWN}
    ),
    JobState.SUBMITTED: frozenset(
        {
            JobState.SPOOLING,
            JobState.COMPLETED,
            JobState.FAILED,
            JobState.CANCELLED,
            JobState.UNKNOWN,
        }
    ),
    JobState.SPOOLING: frozenset(
        {
            JobState.COMPLETED,
            JobState.FAILED,
            JobState.CANCELLED,
            JobState.UNKNOWN,
        }
    ),
    # Operator reconciliation ONLY; never directly back to SUBMITTING.
    JobState.UNKNOWN: frozenset(
        {JobState.COMPLETED, JobState.FAILED, JobState.CANCELLED}
    ),
    JobState.COMPLETED: frozenset(),
    JobState.FAILED: frozenset(),
    JobState.CANCELLED: frozenset(),
}

RECONCILIATION_STATES: frozenset[JobState] = frozenset(
    {JobState.COMPLETED, JobState.FAILED, JobState.CANCELLED}
)


def can_transition(from_state: JobState, to_state: JobState) -> bool:
    """Return True if transitioning from ``from_state`` to ``to_state`` is valid."""
    return to_state in VALID_TRANSITIONS.get(from_state, frozenset())


class LedgerError(Exception):
    """Base error for local SQLite ledger operations."""


class DuplicateIdempotencyKeyError(LedgerError):
    """Raised when attempting to create a job with an existing idempotency key."""

    def __init__(self, idempotency_key: str, existing_job_id: str) -> None:
        self.idempotency_key = idempotency_key
        self.existing_job_id = existing_job_id
        super().__init__(
            f"Idempotency key '{idempotency_key}' already exists (job_id={existing_job_id})."
        )


class InvalidStateTransitionError(LedgerError):
    """Raised when a job state transition violates VALID_TRANSITIONS or loses a race."""


class JobNotFoundError(LedgerError):
    """Raised when a requested job ID does not exist in the ledger."""


@dataclass(frozen=True, slots=True)
class LedgerRecord:
    """Single tracked print job entry persisted in SQLite."""

    job_id: str
    idempotency_key: str
    document_ref: str
    document_sha256: str
    page_count: int
    printer_name: str
    print_settings: dict[str, Any]
    state: JobState
    spooler_job_id: str | None = None
    attempt_count: int = 0
    created_at: str = ""
    updated_at: str = ""
    submitted_at: str | None = None
    completed_at: str | None = None
    failure_code: str | None = None
    failure_message: str | None = None
    reconciliation_note: str | None = None
    reconciled_at: str | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "job_id": self.job_id,
            "idempotency_key": self.idempotency_key,
            "document_ref": self.document_ref,
            "document_sha256": self.document_sha256,
            "page_count": self.page_count,
            "printer_name": self.printer_name,
            "print_settings": self.print_settings,
            "state": self.state.value,
            "spooler_job_id": self.spooler_job_id,
            "attempt_count": self.attempt_count,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "submitted_at": self.submitted_at,
            "completed_at": self.completed_at,
            "failure_code": self.failure_code,
            "failure_message": self.failure_message,
            "reconciliation_note": self.reconciliation_note,
            "reconciled_at": self.reconciled_at,
        }


class JobLedger(ABC):
    """Contract for durable local job state tracking."""

    @abstractmethod
    def initialize(self) -> None:
        """Create/migrate required ledger tables."""

    @abstractmethod
    def get_job(self, job_id: str) -> LedgerRecord | None:
        """Fetch a job record by internal job ID."""


class SQLiteJobLedger(JobLedger):
    """Production M1 SQLite-backed job ledger with atomic transitions."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    def initialize(self) -> None:
        """Create parent directories and initialize/migrate the SQLite schema."""
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as conn:
            user_version = int(conn.execute("PRAGMA user_version;").fetchone()[0])
            conn.executescript(SCHEMA_SQL)
            # Forward-compatible migration check if an M0 stub DB already exists
            if user_version < LEDGER_SCHEMA_VERSION:
                conn.execute(f"PRAGMA user_version = {LEDGER_SCHEMA_VERSION};")

    def create_job(
        self,
        *,
        job_id: str,
        idempotency_key: str,
        document_ref: str,
        document_sha256: str,
        page_count: int,
        printer_name: str,
        settings: PrintSettings,
        initial_state: JobState = JobState.VALIDATING,
    ) -> LedgerRecord:
        """Insert a new job record while enforcing unique idempotency keys."""
        if not idempotency_key or not idempotency_key.strip():
            raise ValueError("idempotency_key must be non-empty")
        if page_count <= 0:
            raise ValueError("page_count must be positive")

        now = utc_now_iso()
        clean_key = idempotency_key.strip()
        settings_json = json.dumps(settings.to_dict(), sort_keys=True)

        with closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE;")
            try:
                conn.execute(
                    """
                    INSERT INTO print_jobs (
                        job_id, idempotency_key, document_ref, document_sha256,
                        page_count, printer_name, print_settings_json, state,
                        attempt_count, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
                    """,
                    (
                        job_id,
                        clean_key,
                        document_ref,
                        document_sha256,
                        page_count,
                        printer_name,
                        settings_json,
                        initial_state.value,
                        now,
                        now,
                    ),
                )
                row = conn.execute(
                    "SELECT * FROM print_jobs WHERE job_id = ?", (job_id,)
                ).fetchone()
                conn.execute("COMMIT;")
                return self._row_to_record(row)
            except sqlite3.IntegrityError as exc:
                if conn.in_transaction:
                    conn.execute("ROLLBACK;")
                existing = self.get_job_by_idempotency_key(clean_key)
                if existing is not None:
                    raise DuplicateIdempotencyKeyError(clean_key, existing.job_id) from exc
                raise LedgerError(f"Database integrity error creating job: {exc}") from exc
            except Exception:
                if conn.in_transaction:
                    conn.execute("ROLLBACK;")
                raise

    def get_job(self, job_id: str) -> LedgerRecord | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM print_jobs WHERE job_id = ?", (job_id,)
            ).fetchone()
            return self._row_to_record(row) if row is not None else None

    def get_job_by_idempotency_key(self, idempotency_key: str) -> LedgerRecord | None:
        with closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM print_jobs WHERE idempotency_key = ?",
                (idempotency_key.strip(),),
            ).fetchone()
            return self._row_to_record(row) if row is not None else None

    def list_jobs(
        self,
        *,
        state: JobState | None = None,
        limit: int = 50,
    ) -> list[LedgerRecord]:
        safe_limit = max(1, min(limit, 500))
        with closing(self._connect()) as conn:
            if state is not None:
                rows = conn.execute(
                    "SELECT * FROM print_jobs WHERE state = ? ORDER BY created_at DESC LIMIT ?",
                    (state.value, safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM print_jobs ORDER BY created_at DESC LIMIT ?",
                    (safe_limit,),
                ).fetchall()
            return [self._row_to_record(row) for row in rows]

    def transition_state(
        self,
        job_id: str,
        *,
        from_state: JobState,
        to_state: JobState,
        spooler_job_id: str | None = None,
        submitted_at: str | None = None,
        completed_at: str | None = None,
        failure_code: str | None = None,
        failure_message: str | None = None,
        increment_attempt: bool = False,
        reconciliation_note: str | None = None,
        reconciled_at: str | None = None,
    ) -> LedgerRecord:
        """Atomically transition a job's state if current state matches ``from_state``."""
        if not can_transition(from_state, to_state):
            raise InvalidStateTransitionError(
                f"Invalid state transition for job '{job_id}': "
                f"{from_state.value} -> {to_state.value}"
            )

        now = utc_now_iso()
        attempt_delta = 1 if increment_attempt else 0

        with closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE;")
            try:
                cursor = conn.execute(
                    """
                    UPDATE print_jobs
                    SET
                        state = ?,
                        spooler_job_id = COALESCE(?, spooler_job_id),
                        submitted_at = COALESCE(?, submitted_at),
                        completed_at = COALESCE(?, completed_at),
                        failure_code = COALESCE(?, failure_code),
                        failure_message = COALESCE(?, failure_message),
                        attempt_count = attempt_count + ?,
                        reconciliation_note = COALESCE(?, reconciliation_note),
                        reconciled_at = COALESCE(?, reconciled_at),
                        updated_at = ?
                    WHERE job_id = ? AND state = ?
                    """,
                    (
                        to_state.value,
                        spooler_job_id,
                        submitted_at,
                        completed_at,
                        failure_code,
                        failure_message,
                        attempt_delta,
                        reconciliation_note,
                        reconciled_at,
                        now,
                        job_id,
                        from_state.value,
                    ),
                )
                if cursor.rowcount != 1:
                    existing = conn.execute(
                        "SELECT state FROM print_jobs WHERE job_id = ?", (job_id,)
                    ).fetchone()
                    conn.execute("ROLLBACK;")
                    if existing is None:
                        raise JobNotFoundError(f"Job '{job_id}' not found.")
                    raise InvalidStateTransitionError(
                        f"Concurrent state mismatch for job '{job_id}': "
                        f"expected {from_state.value}, found {existing['state']}."
                    )

                row = conn.execute(
                    "SELECT * FROM print_jobs WHERE job_id = ?", (job_id,)
                ).fetchone()
                conn.execute("COMMIT;")
                return self._row_to_record(row)
            except Exception:
                if conn.in_transaction:
                    conn.execute("ROLLBACK;")
                raise

    def recover_stale_jobs(self, *, stale_after_seconds: int = 300) -> list[LedgerRecord]:
        """Mark stale in-flight SUBMITTING jobs as UNKNOWN without auto-resubmitting."""
        cutoff = (
            datetime.now(timezone.utc) - timedelta(seconds=max(0, stale_after_seconds))
        ).isoformat()
        recovered: list[LedgerRecord] = []

        with closing(self._connect()) as conn:
            rows = conn.execute(
                """
                SELECT job_id FROM print_jobs
                WHERE state = ? AND updated_at <= ?
                ORDER BY updated_at ASC
                """,
                (JobState.SUBMITTING.value, cutoff),
            ).fetchall()

        for row in rows:
            job_id = str(row["job_id"])
            try:
                updated = self.transition_state(
                    job_id,
                    from_state=JobState.SUBMITTING,
                    to_state=JobState.UNKNOWN,
                    failure_code="STALE_SUBMITTING_RECOVERY",
                    failure_message=(
                        "Agent restarted or timed out while job was SUBMITTING. "
                        "Outcome unknown; do NOT auto-retry without reconciliation."
                    ),
                )
                recovered.append(updated)
            except InvalidStateTransitionError:
                continue

        return recovered

    def reconcile_job(
        self,
        job_id: str,
        *,
        resolution_state: JobState,
        note: str | None = None,
    ) -> LedgerRecord:
        """Explicitly resolve an UNKNOWN job to COMPLETED, FAILED, or CANCELLED."""
        if resolution_state not in RECONCILIATION_STATES:
            raise InvalidStateTransitionError(
                f"Reconciliation target must be one of "
                f"{sorted(s.value for s in RECONCILIATION_STATES)}, got {resolution_state.value}."
            )
        current = self.get_job(job_id)
        if current is None:
            raise JobNotFoundError(f"Job '{job_id}' not found.")
        if current.state != JobState.UNKNOWN:
            raise InvalidStateTransitionError(
                f"Only UNKNOWN jobs may be reconciled (job '{job_id}' is {current.state.value})."
            )

        now = utc_now_iso()
        return self.transition_state(
            job_id,
            from_state=JobState.UNKNOWN,
            to_state=resolution_state,
            completed_at=now if resolution_state == JobState.COMPLETED else None,
            reconciliation_note=note or f"Reconciled to {resolution_state.value}.",
            reconciled_at=now,
        )

    @staticmethod
    def _row_to_record(row: sqlite3.Row) -> LedgerRecord:
        return LedgerRecord(
            job_id=str(row["job_id"]),
            idempotency_key=str(row["idempotency_key"]),
            document_ref=str(row["document_ref"]),
            document_sha256=str(row["document_sha256"]),
            page_count=int(row["page_count"]),
            printer_name=str(row["printer_name"]),
            print_settings=json.loads(str(row["print_settings_json"])),
            state=JobState(str(row["state"])),
            spooler_job_id=row["spooler_job_id"],
            attempt_count=int(row["attempt_count"]),
            created_at=str(row["created_at"]),
            updated_at=str(row["updated_at"]),
            submitted_at=row["submitted_at"],
            completed_at=row["completed_at"],
            failure_code=row["failure_code"],
            failure_message=row["failure_message"],
            reconciliation_note=row["reconciliation_note"],
            reconciled_at=row["reconciled_at"],
        )


# Preserve M0 alias for backward compatibility with existing foundation tests.
SQLiteJobLedgerStub = SQLiteJobLedger
