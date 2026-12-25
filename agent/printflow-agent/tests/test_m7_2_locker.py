"""Tests for M7.2 local-only VirtualLockerSimulator & CLI controls."""

from __future__ import annotations

from pathlib import Path

import pytest

from src.hardware.locker_sim import VirtualLockerSimulator
from src.main import main as cli_main


def test_locker_persists_across_restart_and_records_events(tmp_path: Path) -> None:
    state_file = tmp_path / "locker.json"
    lk1 = VirtualLockerSimulator(state_path=state_file)
    assert len(lk1.list_compartments()) == 6

    lk1.open_door("compartment_01")
    lk1.close_door("compartment_01")
    lk1.set_fault("compartment_02", "SENSOR_FAULT")

    # Simulate restart
    lk2 = VirtualLockerSimulator(state_path=state_file)
    assert lk2.inspect("compartment_01").door_state == "DOOR_CLOSED"
    assert lk2.inspect("compartment_02").status == "FAULT"
    assert lk2.inspect("compartment_02").door_state == "SENSOR_FAULT"
    lk2.clear_fault("compartment_02")
    assert lk2.inspect("compartment_02").status == "AVAILABLE"
    assert len(lk2.events) == 4


def test_locker_cli_commands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    state_file = tmp_path / "cli_locker.json"
    monkeypatch.setenv("PRINTFLOW_LOCKER_STATE_PATH", str(state_file))

    assert cli_main(["locker", "status"]) == 0
    assert cli_main(["locker", "list"]) == 0
    assert cli_main(["locker", "inspect", "compartment_01"]) == 0
    assert cli_main(["locker", "open", "compartment_01"]) == 0
    assert cli_main(["locker", "close", "compartment_01"]) == 0
    assert cli_main(["locker", "fault", "compartment_01", "--type", "SENSOR_FAULT"]) == 0
    assert cli_main(["locker", "clear-fault", "compartment_01"]) == 0
    assert cli_main(["locker", "events"]) == 0
    out = capsys.readouterr().out
    assert "locker_bank_demo_01" in out
    assert "ADMIN_OPEN_DOOR" in out
    assert "FAULT_CLEARED" in out
