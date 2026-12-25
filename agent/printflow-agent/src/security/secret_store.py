"""OS-backed secret storage for PrintFlow Windows agent station credentials.

Security invariant:
    Raw station HMAC secrets MUST NEVER be stored in SQLite or plaintext files.
    On Windows, ``WindowsCredentialSecretStore`` uses Windows Credential Manager
    via ``pywin32`` (``win32cred``). If unavailable, operations FAIL CLOSED.
"""

from __future__ import annotations

import json
from abc import ABC, abstractmethod
from dataclasses import dataclass


class SecretStoreError(RuntimeError):
    """Raised when secure OS-backed secret storage is unavailable or fails."""


@dataclass(frozen=True, slots=True)
class StationCredentials:
    """Enrolled station identity and secret (never logged or written to SQLite)."""

    station_id: str
    shop_id: str
    credential_id: str
    secret: str


class SecretStore(ABC):
    """Contract for securely persisting and retrieving station credentials."""

    @abstractmethod
    def save_credentials(self, creds: StationCredentials) -> None:
        """Persist station credentials securely."""

    @abstractmethod
    def load_credentials(self, station_id: str) -> StationCredentials | None:
        """Retrieve station credentials, or None if not enrolled."""

    @abstractmethod
    def delete_credentials(self, station_id: str) -> None:
        """Delete stored credentials for a station."""


class WindowsCredentialSecretStore(SecretStore):
    """Windows Credential Manager implementation backed by ``win32cred``."""

    TARGET_PREFIX = "PrintFlow/Agent/"

    def _target_name(self, station_id: str) -> str:
        return f"{self.TARGET_PREFIX}{station_id.strip()}"

    def save_credentials(self, creds: StationCredentials) -> None:
        try:
            import win32cred
        except ImportError as exc:
            raise SecretStoreError(
                "Windows Credential Manager (win32cred) is unavailable; "
                "refusing to store plaintext station credentials."
            ) from exc

        blob = json.dumps(
            {
                "station_id": creds.station_id,
                "shop_id": creds.shop_id,
                "credential_id": creds.credential_id,
                "secret": creds.secret,
            }
        )

        credential = {
            "Type": win32cred.CRED_TYPE_GENERIC,
            "TargetName": self._target_name(creds.station_id),
            "UserName": creds.credential_id,
            "CredentialBlob": blob,
            "Persist": win32cred.CRED_PERSIST_LOCAL_MACHINE,
        }
        try:
            win32cred.CredWrite(credential, 0)
        except Exception as exc:
            raise SecretStoreError(f"Failed to write Windows credential: {exc}") from exc

    def load_credentials(self, station_id: str) -> StationCredentials | None:
        try:
            import win32cred
        except ImportError as exc:
            raise SecretStoreError(
                "Windows Credential Manager (win32cred) is unavailable."
            ) from exc

        try:
            entry = win32cred.CredRead(
                self._target_name(station_id), win32cred.CRED_TYPE_GENERIC
            )
        except Exception:
            return None

        raw_blob = entry.get("CredentialBlob")
        if not raw_blob:
            return None
        try:
            text_blob = (
                bytes(raw_blob).decode("utf-16le")
                if isinstance(raw_blob, (bytes, bytearray, memoryview))
                else str(raw_blob)
            )
            decoded = json.loads(text_blob)
            return StationCredentials(
                station_id=str(decoded["station_id"]),
                shop_id=str(decoded["shop_id"]),
                credential_id=str(decoded["credential_id"]),
                secret=str(decoded["secret"]),
            )
        except Exception as exc:
            raise SecretStoreError(f"Stored credential payload is unreadable: {exc}") from exc

    def delete_credentials(self, station_id: str) -> None:
        try:
            import win32cred
        except ImportError as exc:
            raise SecretStoreError(
                "Windows Credential Manager (win32cred) is unavailable."
            ) from exc

        try:
            win32cred.CredDelete(
                self._target_name(station_id), win32cred.CRED_TYPE_GENERIC
            )
        except Exception:
            return


class InMemorySecretStore(SecretStore):
    """Injectable in-memory secret store strictly for automated tests."""

    def __init__(self) -> None:
        self._store: dict[str, StationCredentials] = {}

    def save_credentials(self, creds: StationCredentials) -> None:
        self._store[creds.station_id] = creds

    def load_credentials(self, station_id: str) -> StationCredentials | None:
        return self._store.get(station_id)

    def delete_credentials(self, station_id: str) -> None:
        self._store.pop(station_id, None)
