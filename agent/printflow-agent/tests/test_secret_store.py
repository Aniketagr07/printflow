"""Regression tests for WindowsCredentialSecretStore (pywin32 str vs bytes fix)."""

from __future__ import annotations

import json
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from src.security.secret_store import (
    SecretStoreError,
    StationCredentials,
    WindowsCredentialSecretStore,
)


@pytest.fixture
def fake_win32cred(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    mod = SimpleNamespace(
        CRED_TYPE_GENERIC=1,
        CRED_PERSIST_LOCAL_MACHINE=2,
        CredWrite=MagicMock(),
        CredRead=MagicMock(),
        CredDelete=MagicMock(),
    )
    monkeypatch.setitem(sys.modules, "win32cred", mod)
    return mod


def _sample_creds() -> StationCredentials:
    return StationCredentials(
        station_id="stn_01",
        shop_id="shop_demo_local",
        credential_id="cred_01",
        secret="pfsec_test_value",
    )


def _sample_payload() -> dict[str, str]:
    creds = _sample_creds()
    return {
        "station_id": creds.station_id,
        "shop_id": creds.shop_id,
        "credential_id": creds.credential_id,
        "secret": creds.secret,
    }


def test_save_credentials_passes_unicode_str_blob(fake_win32cred: SimpleNamespace) -> None:
    store = WindowsCredentialSecretStore()
    creds = _sample_creds()

    store.save_credentials(creds)

    fake_win32cred.CredWrite.assert_called_once()
    cred_arg, flags = fake_win32cred.CredWrite.call_args.args
    assert flags == 0
    assert cred_arg["Type"] == fake_win32cred.CRED_TYPE_GENERIC
    assert cred_arg["TargetName"] == "PrintFlow/Agent/stn_01"
    assert cred_arg["UserName"] == "cred_01"
    assert cred_arg["Persist"] == fake_win32cred.CRED_PERSIST_LOCAL_MACHINE
    assert isinstance(cred_arg["CredentialBlob"], str)
    assert not isinstance(cred_arg["CredentialBlob"], (bytes, bytearray))
    assert json.loads(cred_arg["CredentialBlob"]) == _sample_payload()


def test_save_credentials_raises_on_write_failure(fake_win32cred: SimpleNamespace) -> None:
    fake_win32cred.CredWrite.side_effect = RuntimeError("access denied")
    store = WindowsCredentialSecretStore()

    with pytest.raises(SecretStoreError, match="Failed to write Windows credential"):
        store.save_credentials(_sample_creds())


def test_load_credentials_decodes_utf16le_bytes(fake_win32cred: SimpleNamespace) -> None:
    fake_win32cred.CredRead.return_value = {
        "CredentialBlob": json.dumps(_sample_payload()).encode("utf-16le"),
    }
    store = WindowsCredentialSecretStore()

    assert store.load_credentials("stn_01") == _sample_creds()


def test_load_credentials_decodes_unicode_str(fake_win32cred: SimpleNamespace) -> None:
    fake_win32cred.CredRead.return_value = {
        "CredentialBlob": json.dumps(_sample_payload()),
    }
    store = WindowsCredentialSecretStore()

    assert store.load_credentials("stn_01") == _sample_creds()


def test_load_credentials_returns_none_on_error_or_empty(
    fake_win32cred: SimpleNamespace,
) -> None:
    store = WindowsCredentialSecretStore()

    fake_win32cred.CredRead.side_effect = RuntimeError("not found")
    assert store.load_credentials("stn_01") is None

    fake_win32cred.CredRead.side_effect = None
    fake_win32cred.CredRead.return_value = {"CredentialBlob": ""}
    assert store.load_credentials("stn_01") is None

    fake_win32cred.CredRead.return_value = {}
    assert store.load_credentials("stn_01") is None


def test_load_credentials_raises_on_corrupt_json(fake_win32cred: SimpleNamespace) -> None:
    fake_win32cred.CredRead.return_value = {"CredentialBlob": "{not-valid-json"}
    store = WindowsCredentialSecretStore()

    with pytest.raises(SecretStoreError, match="Stored credential payload is unreadable"):
        store.load_credentials("stn_01")


def test_delete_credentials_calls_cred_delete(fake_win32cred: SimpleNamespace) -> None:
    store = WindowsCredentialSecretStore()

    store.delete_credentials("stn_01")

    fake_win32cred.CredDelete.assert_called_once_with(
        "PrintFlow/Agent/stn_01",
        fake_win32cred.CRED_TYPE_GENERIC,
    )
