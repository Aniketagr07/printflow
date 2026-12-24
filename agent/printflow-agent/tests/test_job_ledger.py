"""Automated tests for M1.5 / M1.6 SQLite job ledger, state machine, and crash recovery."""

from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from src.printing.models import PrintSettings
from src.queue.ledger import (
    DuplicateIdempotencyKeyError,
    InvalidStateTransitionError,
    JobState,
    SQLiteJobLedger,
)


def _new_ledger(tmp_path: Path) -> SQLiteJobLedger:
    ledger = SQLiteJobLedger(tmp_path / "ledger.db")
    ledger.initialize()
    return ledger


def _create(
    ledger: SQLiteJobLedger,
    job_id: str = "job_1",
    key: str = "idem-1",
) -> None:
    ledger.create_job(
        job_id=job_id,
        idempotency_key=key,
        document_ref="doc.pdf",
        document_sha256="abc123",
        page_count=2,
        printer_name="HP LaserJet",
        settings=PrintSettings(copies=1, color=False, duplex=False, paper_size="A4"),
    )


def test_job_creation_and_persistence_after_restart(tmp_path: Path) -> None:
    db_path = tmp_path / "restart.db"
    ledger1 = SQLiteJobLedger(db_path)
    ledger1.initialize()
    _create(ledger1, "job_persist", "key-persist")

    # Simulate restart with a brand new ledger instance
    ledger2 = SQLiteJobLedger(db_path)
    loaded = ledger2.get_job("job_persist")
    assert loaded is not None
    assert loaded.job_id == "job_persist"
    assert loaded.idempotency_key == "key-persist"
    assert loaded.state == JobState.VALIDATING
    assert loaded.page_count == 2


def test_valid_state_transitions(tmp_path: Path) -> None:
    ledger = _new_ledger(tmp_path)
    _create(ledger, "job_flow", "key-flow")

    j = ledger.transition_state("job_flow", from_state=JobState.VALIDATING, to_state=JobState.QUEUED)
    assert j.state == JobState.QUEUED

    j = ledger.transition_state(
        "job_flow",
        from_state=JobState.QUEUED,
        to_state=JobState.SUBMITTING,
        increment_attempt=True,
    )
    assert j.state == JobState.SUBMITTING
    assert j.attempt_count == 1

    j = ledger.transition_state(
        "job_flow",
        from_state=JobState.SUBMITTING,
        to_state=JobState.SUBMITTED,
        spooler_job_id="42",
        submitted_at="2026-12-24T00:00:00+00:00",
    )
    assert j.state == JobState.SUBMITTED
    assert j.spooler_job_id == "42"

    j = ledger.transition_state("job_flow", from_state=JobState.SUBMITTED, to_state=JobState.SPOOLING)
    assert j.state == JobState.SPOOLING

    j = ledger.transition_state(
        "job_flow",
        from_state=JobState.SPOOLING,
        to_state=JobState.COMPLETED,
        completed_at="2026-12-24T00:01:00+00:00",
    )
    assert j.state == JobState.COMPLETED
    assert j.completed_at is not None


def test_duplicate_idempotency_key_rejected(tmp_path: Path) -> None:
    ledger = _new_ledger(tmp_path)
    _create(ledger, "job_a", "same-key")
    with pytest.raises(DuplicateIdempotencyKeyError) as exc:
        _create(ledger, "job_b", "same-key")
    assert exc.value.existing_job_id == "job_a"


def test_invalid_state_transition_rejected(tmp_path: Path) -> None:
    ledger = _new_ledger(tmp_path)
    _create(ledger, "job_bad", "key-bad")
    with pytest.raises(InvalidStateTransitionError):
        ledger.transition_state(
            "job_bad", from_state=JobState.VALIDATING, to_state=JobState.COMPLETED
        )


def test_unknown_job_recovery_and_explicit_reconciliation(tmp_path: Path) -> None:
    ledger = _new_ledger(tmp_path)
    _create(ledger, "job_crash", "key-crash")
    ledger.transition_state("job_crash", from_state=JobState.VALIDATING, to_state=JobState.QUEUED)
    ledger.transition_state(
        "job_crash",
        from_state=JobState.QUEUED,
        to_state=JobState.SUBMITTING,
        increment_attempt=True,
    )

    # Backdate updated_at to simulate a crashed/stale SUBMITTING job
    with closing(sqlite3.connect(ledger.db_path)) as conn:
        conn.execute(
            "UPDATE print_jobs SET updated_at = ? WHERE job_id = ?",
            ("2020-01-01T00:00:00+00:00", "job_crash"),
        )
        conn.commit()

    recovered = ledger.recover_stale_jobs(stale_after_seconds=60)
    assert len(recovered) == 1
    assert recovered[0].state == JobState.UNKNOWN
    assert recovered[0].failure_code == "STALE_SUBMITTING_RECOVERY"

    # UNKNOWN must NOT transition directly back to SUBMITTING
    with pytest.raises(InvalidStateTransitionError):
        ledger.transition_state(
            "job_crash", from_state=JobState.UNKNOWN, to_state=JobState.SUBMITTING
        )

    reconciled = ledger.reconcile_job(
        "job_crash",
        resolution_state=JobState.FAILED,
        note="Verified spooler queue empty.",
    )
    assert reconciled.state == JobState.FAILED
    assert reconciled.reconciliation_note == "Verified spooler queue empty."
    assert reconciled.reconciled_at is not None
