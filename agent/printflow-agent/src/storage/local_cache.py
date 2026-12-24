"""Persistent local document cache for PrintFlow Windows agent (M6.2 R2-Free).

Security & durability invariants:
- Files are keyed strictly by server-generated ``document_id`` (regex-validated);
  student-supplied filenames are NEVER used as filesystem paths.
- Restrictive Windows ACLs (best-effort ``icacls``) or POSIX ``0o700`` are applied
  to the cache directory.
- Writes go to a temporary file in the same directory, flush + ``os.fsync()``,
  verify SHA-256 against the authoritative digest, and atomically rename via
  ``os.replace()``.
- ``get_verified()`` always re-computes SHA-256 before returning a path so a
  tampered or corrupted file is never printed.
- Retention cleanup NEVER deletes documents in active or ambiguous states
  (``VALIDATED``, ``ACTIVE``, ``PRINTING``, ``UNKNOWN``, ``RECONCILIATION_REQUIRED``);
  only ``TERMINAL`` entries older than ``retention_hours`` are removed.
"""

from __future__ import annotations

import errno
import json
import logging
import os
import re
import subprocess
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from typing import Literal

LOGGER = logging.getLogger("printflow.agent.cache")

_DOCUMENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{2,128}$")
_SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")

CacheState = Literal[
    "ACTIVE",
    "VALIDATED",
    "PRINTING",
    "UNKNOWN",
    "RECONCILIATION_REQUIRED",
    "TERMINAL",
]

_PROTECTED_STATES = frozenset(
    {"ACTIVE", "VALIDATED", "PRINTING", "UNKNOWN", "RECONCILIATION_REQUIRED"}
)


class CacheError(RuntimeError):
    """Structured error raised for local document cache failures."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        self.message = message
        super().__init__(f"[{code}] {message}")


@dataclass(frozen=True, slots=True)
class CacheEntryMeta:
    document_id: str
    sha256: str
    size_bytes: int
    state: CacheState
    stored_at: str
    updated_at: str
    terminal_at: str | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "document_id": self.document_id,
            "sha256": self.sha256,
            "size_bytes": self.size_bytes,
            "state": self.state,
            "stored_at": self.stored_at,
            "updated_at": self.updated_at,
            "terminal_at": self.terminal_at,
        }


@dataclass(frozen=True, slots=True)
class CacheCleanupReport:
    deleted_count: int
    kept_protected_count: int
    kept_within_retention_count: int
    errors_count: int


def _utc_now(now: datetime | None = None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    return now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)


def _compute_file_sha256(path: Path) -> str:
    digest = sha256()
    with path.open("rb") as handle:
        while True:
            chunk = handle.read(65536)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


class LocalDocumentCache:
    """Atomic, hash-verified, restart-safe local document cache."""

    def __init__(self, cache_dir: Path, *, apply_acls: bool = True) -> None:
        self.cache_dir = Path(cache_dir)
        self._apply_acls = apply_acls
        self.initialize()

    def initialize(self) -> None:
        try:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
        except PermissionError as exc:
            raise CacheError("PERMISSION_DENIED", f"Cannot create cache directory: {exc}") from exc
        except OSError as exc:
            raise CacheError("CACHE_INIT_FAILED", f"Cannot initialize cache directory: {exc}") from exc

        if self._apply_acls:
            self._restrict_directory_permissions()

    def _restrict_directory_permissions(self) -> None:
        try:
            if os.name == "nt":
                username = os.environ.get("USERNAME")
                if username:
                    subprocess.run(
                        [
                            "icacls",
                            str(self.cache_dir),
                            "/inheritance:r",
                            "/grant:r",
                            f"{username}:(OI)(CI)F",
                        ],
                        check=False,
                        capture_output=True,
                        timeout=5,
                    )
            else:
                os.chmod(self.cache_dir, 0o700)
        except Exception:
            # Best-effort hardening; never block operation on non-critical ACL tool failure.
            LOGGER.warning("Could not apply restrictive ACLs to cache directory.")

    def _validate_document_id(self, document_id: str) -> str:
        clean = document_id.strip()
        if not _DOCUMENT_ID_RE.match(clean):
            raise CacheError(
                "INVALID_DOCUMENT_ID",
                "Document ID contains invalid characters or length.",
            )
        return clean

    def _validate_sha256(self, value: str) -> str:
        clean = value.strip().lower()
        if not _SHA256_RE.match(clean):
            raise CacheError("INVALID_SHA256", "Expected SHA-256 must be 64 hex characters.")
        return clean

    def _pdf_path(self, document_id: str) -> Path:
        return self.cache_dir / f"{document_id}.pdf"

    def _meta_path(self, document_id: str) -> Path:
        return self.cache_dir / f"{document_id}.meta.json"

    def _write_meta_atomic(self, meta: CacheEntryMeta) -> None:
        meta_path = self._meta_path(meta.document_id)
        tmp_path = self.cache_dir / f".{meta.document_id}.meta.tmp"
        raw = json.dumps(meta.to_dict(), separators=(",", ":")).encode("utf-8")
        try:
            with tmp_path.open("wb") as handle:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, meta_path)
        except OSError as exc:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            if exc.errno == errno.ENOSPC:
                raise CacheError("DISK_FULL", "Insufficient disk space to persist cache metadata.") from exc
            if isinstance(exc, PermissionError):
                raise CacheError("PERMISSION_DENIED", "Permission denied writing cache metadata.") from exc
            raise CacheError("IO_ERROR", f"Failed to persist cache metadata: {exc}") from exc

    def _read_meta(self, document_id: str) -> CacheEntryMeta | None:
        meta_path = self._meta_path(document_id)
        if not meta_path.is_file():
            return None
        try:
            raw = json.loads(meta_path.read_text(encoding="utf-8"))
            return CacheEntryMeta(
                document_id=str(raw["document_id"]),
                sha256=str(raw["sha256"]).lower(),
                size_bytes=int(raw["size_bytes"]),
                state=str(raw["state"]),  # type: ignore[arg-type]
                stored_at=str(raw["stored_at"]),
                updated_at=str(raw["updated_at"]),
                terminal_at=str(raw["terminal_at"]) if raw.get("terminal_at") else None,
            )
        except Exception:
            return None

    def put_bytes(
        self,
        document_id: str,
        data: bytes,
        *,
        expected_sha256: str,
        state: CacheState = "ACTIVE",
        now: datetime | None = None,
    ) -> CacheEntryMeta:
        """Atomically write PDF bytes after verifying SHA-256."""
        doc_id = self._validate_document_id(document_id)
        expected = self._validate_sha256(expected_sha256)
        if not data:
            raise CacheError("EMPTY_DOCUMENT", "Refusing to cache an empty document.")

        actual = sha256(data).hexdigest().lower()
        if actual != expected:
            raise CacheError(
                "SHA256_MISMATCH",
                "Document SHA-256 does not match authoritative hash.",
            )

        pdf_path = self._pdf_path(doc_id)
        tmp_path = self.cache_dir / f".{doc_id}.pdf.tmp"
        try:
            with tmp_path.open("wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, pdf_path)
        except OSError as exc:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            if exc.errno == errno.ENOSPC:
                raise CacheError("DISK_FULL", "Insufficient disk space to cache document.") from exc
            if isinstance(exc, PermissionError):
                raise CacheError("PERMISSION_DENIED", "Permission denied caching document.") from exc
            raise CacheError("IO_ERROR", f"Failed to cache document: {exc}") from exc

        now_iso = _utc_now(now).isoformat()
        meta = CacheEntryMeta(
            document_id=doc_id,
            sha256=actual,
            size_bytes=len(data),
            state=state,
            stored_at=now_iso,
            updated_at=now_iso,
            terminal_at=now_iso if state == "TERMINAL" else None,
        )
        self._write_meta_atomic(meta)
        return meta

    def put_file(
        self,
        document_id: str,
        source_path: Path,
        *,
        expected_sha256: str,
        state: CacheState = "ACTIVE",
        now: datetime | None = None,
    ) -> CacheEntryMeta:
        """Read a validated local temp file and atomically cache it."""
        return self.put_bytes(
            document_id,
            source_path.read_bytes(),
            expected_sha256=expected_sha256,
            state=state,
            now=now,
        )

    def get_verified(self, document_id: str, expected_sha256: str) -> Path | None:
        """Return cached PDF path ONLY if file exists and SHA-256 matches."""
        doc_id = self._validate_document_id(document_id)
        expected = self._validate_sha256(expected_sha256)
        pdf_path = self._pdf_path(doc_id)
        if not pdf_path.is_file():
            return None

        actual = _compute_file_sha256(pdf_path).lower()
        if actual != expected:
            LOGGER.error(
                "Cached document SHA-256 mismatch; refusing to serve corrupted file.",
                extra={"document_id": doc_id},
            )
            raise CacheError(
                "SHA256_MISMATCH",
                "Cached document hash does not match authoritative hash.",
            )
        return pdf_path

    def mark_state(
        self,
        document_id: str,
        state: CacheState,
        *,
        now: datetime | None = None,
    ) -> CacheEntryMeta | None:
        doc_id = self._validate_document_id(document_id)
        existing = self._read_meta(doc_id)
        if existing is None:
            return None
        now_iso = _utc_now(now).isoformat()
        updated = CacheEntryMeta(
            document_id=existing.document_id,
            sha256=existing.sha256,
            size_bytes=existing.size_bytes,
            state=state,
            stored_at=existing.stored_at,
            updated_at=now_iso,
            terminal_at=now_iso if state == "TERMINAL" else None,
        )
        self._write_meta_atomic(updated)
        return updated

    def get_meta(self, document_id: str) -> CacheEntryMeta | None:
        return self._read_meta(self._validate_document_id(document_id))

    def cleanup_expired(
        self,
        *,
        retention_hours: float = 24.0,
        now: datetime | None = None,
    ) -> CacheCleanupReport:
        """Remove ONLY TERMINAL cached documents past retention window."""
        current = _utc_now(now)
        cutoff = current - timedelta(hours=max(0.0, retention_hours))

        deleted = 0
        kept_protected = 0
        kept_recent = 0
        errors = 0

        for meta_file in sorted(self.cache_dir.glob("*.meta.json")):
            doc_id = meta_file.name[: -len(".meta.json")]
            if not _DOCUMENT_ID_RE.match(doc_id):
                continue
            meta = self._read_meta(doc_id)
            if meta is None:
                errors += 1
                continue

            if meta.state in _PROTECTED_STATES:
                kept_protected += 1
                continue

            if not meta.terminal_at:
                kept_protected += 1
                continue

            try:
                term_dt = datetime.fromisoformat(meta.terminal_at)
                if term_dt.tzinfo is None:
                    term_dt = term_dt.replace(tzinfo=timezone.utc)
            except ValueError:
                kept_protected += 1
                continue

            if term_dt > cutoff:
                kept_recent += 1
                continue

            try:
                self._pdf_path(doc_id).unlink(missing_ok=True)
                meta_file.unlink(missing_ok=True)
                deleted += 1
            except OSError:
                errors += 1

        # Clean stray partial .tmp files safely without touching live PDFs.
        for tmp_file in self.cache_dir.glob(".*.tmp"):
            try:
                tmp_file.unlink(missing_ok=True)
            except OSError:
                errors += 1

        LOGGER.info(
            "Local cache retention sweep completed.",
            extra={
                "deleted": deleted,
                "kept_protected": kept_protected,
                "kept_within_retention": kept_recent,
                "errors": errors,
            },
        )
        return CacheCleanupReport(
            deleted_count=deleted,
            kept_protected_count=kept_protected,
            kept_within_retention_count=kept_recent,
            errors_count=errors,
        )
