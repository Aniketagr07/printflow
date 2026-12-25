"""Authenticated HTTP client for the PrintFlow M4 Agent Bridge."""

from __future__ import annotations

import json
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import requests

from src.security.hmac_auth import build_signed_headers, sha256_hex_bytes
from src.security.secret_store import StationCredentials


class AgentClientError(RuntimeError):
    """Raised when an authenticated agent API call fails."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        self.status_code = status_code
        self.code = code
        self.message = message
        super().__init__(f"[{status_code}] {code}: {message}")


@dataclass(frozen=True, slots=True)
class ClaimedProcessingJob:
    """Document-processing lease returned by ``POST /api/v1/agent/documents/claim``."""

    processing_job_id: str
    document_id: str
    shop_id: str
    document_sha256: str
    attempt_count: int
    lease_token: str
    download_path: str
    lease_expires_at: str


@dataclass(frozen=True, slots=True)
class LeasedJob:
    """Job lease returned by ``POST /api/v1/agent/poll``."""

    job_id: str
    order_id: str
    shop_id: str
    station_id: str
    document_id: str
    document_sha256: str
    print_settings: dict[str, Any]
    status: str
    lease_token: str
    lease_expires_at: str


class AuthenticatedAgentClient:
    """Signs every request with per-station HMAC-SHA256 headers and nonces."""

    def __init__(
        self,
        *,
        api_base_url: str,
        credentials: StationCredentials,
        timeout_seconds: float = 15.0,
        session: requests.Session | None = None,
    ) -> None:
        self.api_base_url = api_base_url.rstrip("/")
        self.credentials = credentials
        self.timeout_seconds = timeout_seconds
        self._session = session if session is not None else requests.Session()

    def _signed_request(
        self,
        method: str,
        path: str,
        *,
        payload: dict[str, Any] | None = None,
        extra_headers: dict[str, str] | None = None,
    ) -> requests.Response:
        body_bytes = (
            json.dumps(payload, separators=(",", ":")).encode("utf-8")
            if payload is not None
            else b""
        )
        headers = build_signed_headers(
            station_id=self.credentials.station_id,
            credential_id=self.credentials.credential_id,
            secret=self.credentials.secret,
            method=method,
            path=path,
            body_bytes=body_bytes,
        )
        if payload is not None:
            headers["Content-Type"] = "application/json"
        if extra_headers:
            headers.update(extra_headers)

        url = f"{self.api_base_url}{path}"
        return self._session.request(
            method=method,
            url=url,
            data=body_bytes if method.upper() != "GET" else None,
            headers=headers,
            timeout=self.timeout_seconds,
        )

    @staticmethod
    def _parse_json_or_raise(resp: requests.Response) -> dict[str, Any]:
        if resp.status_code >= 400:
            try:
                err = resp.json().get("error", {})
                raise AgentClientError(
                    resp.status_code,
                    str(err.get("code", "HTTP_ERROR")),
                    str(err.get("message", resp.text)),
                )
            except AgentClientError:
                raise
            except Exception as exc:
                raise AgentClientError(resp.status_code, "HTTP_ERROR", resp.text) from exc
        return resp.json()  # type: ignore[no-any-return]

    def claim_processing_job(self) -> ClaimedProcessingJob | None:
        resp = self._signed_request("POST", "/api/v1/agent/documents/claim", payload={})
        data = self._parse_json_or_raise(resp)
        job = data.get("job")
        if not job:
            return None
        return ClaimedProcessingJob(
            processing_job_id=str(job["processingJobId"]),
            document_id=str(job["documentId"]),
            shop_id=str(job["shopId"]),
            document_sha256=str(job["documentSha256"]),
            attempt_count=int(job.get("attemptCount", 1)),
            lease_token=str(data["leaseToken"]),
            download_path=str(data["downloadPath"]),
            lease_expires_at=str(job["leaseExpiresAt"]),
        )

    def download_processing_document(
        self,
        job: ClaimedProcessingJob,
        *,
        max_bytes: int = 5 * 1024 * 1024,
        dest_dir: Path | None = None,
    ) -> Path:
        resp = self._signed_request(
            "GET",
            job.download_path,
            extra_headers={"X-Lease-Token": job.lease_token},
        )
        if resp.status_code >= 400:
            self._parse_json_or_raise(resp)
        raw = resp.content
        if len(raw) == 0:
            raise AgentClientError(422, "EMPTY_FILE", "Downloaded document is empty.")
        if len(raw) > max_bytes:
            raise AgentClientError(413, "FILE_TOO_LARGE", "Downloaded document exceeds limit.")
        actual_sha = sha256_hex_bytes(raw)
        if actual_sha.lower() != job.document_sha256.lower():
            raise AgentClientError(
                409,
                "DOCUMENT_HASH_MISMATCH",
                "Downloaded document SHA-256 mismatch.",
            )
        target_dir = dest_dir if dest_dir is not None else Path(tempfile.gettempdir())
        target_dir.mkdir(parents=True, exist_ok=True)
        out_path = target_dir / f"printflow_proc_{job.document_id}.pdf"
        out_path.write_bytes(raw)
        return out_path

    def submit_processing_result(
        self,
        job: ClaimedProcessingJob,
        result_payload: dict[str, Any],
    ) -> dict[str, Any]:
        payload = {
            "processingJobId": job.processing_job_id,
            **result_payload,
        }
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/documents/{job.document_id}/result",
            payload=payload,
            extra_headers={"X-Lease-Token": job.lease_token},
        )
        return self._parse_json_or_raise(resp)

    def poll(self) -> LeasedJob | None:
        resp = self._signed_request("POST", "/api/v1/agent/poll", payload={})
        data = self._parse_json_or_raise(resp)
        job = data.get("job")
        if not job:
            return None
        return LeasedJob(
            job_id=str(job["jobId"]),
            order_id=str(job["orderId"]),
            shop_id=str(job["shopId"]),
            station_id=str(job["stationId"]),
            document_id=str(job["documentId"]),
            document_sha256=str(job["documentSha256"]),
            print_settings=dict(job["printSettings"]),
            status=str(job["status"]),
            lease_token=str(data["leaseToken"]),
            lease_expires_at=str(data["leaseExpiresAt"]),
        )

    def acknowledge(self, job_id: str, lease_token: str) -> dict[str, Any]:
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/jobs/{job_id}/acknowledge",
            payload={},
            extra_headers={"X-Lease-Token": lease_token},
        )
        return self._parse_json_or_raise(resp)

    def heartbeat(self, job_id: str, lease_token: str) -> dict[str, Any]:
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/jobs/{job_id}/heartbeat",
            payload={},
            extra_headers={"X-Lease-Token": lease_token},
        )
        return self._parse_json_or_raise(resp)

    def report_progress(
        self,
        job_id: str,
        lease_token: str,
        status: str,
        *,
        spooler_job_id: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"status": status}
        if spooler_job_id is not None:
            payload["spoolerJobId"] = spooler_job_id
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/jobs/{job_id}/progress",
            payload=payload,
            extra_headers={"X-Lease-Token": lease_token},
        )
        return self._parse_json_or_raise(resp)

    def report_complete(
        self,
        job_id: str,
        lease_token: str,
        *,
        spooler_job_id: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if spooler_job_id is not None:
            payload["spoolerJobId"] = spooler_job_id
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/jobs/{job_id}/complete",
            payload=payload,
            extra_headers={"X-Lease-Token": lease_token},
        )
        return self._parse_json_or_raise(resp)

    def report_fail(
        self,
        job_id: str,
        lease_token: str,
        *,
        status: str,
        error_code: str,
        error_message: str,
    ) -> dict[str, Any]:
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/jobs/{job_id}/fail",
            payload={
                "status": status,
                "errorCode": error_code,
                "errorMessage": error_message,
            },
            extra_headers={"X-Lease-Token": lease_token},
        )
        return self._parse_json_or_raise(resp)

    def reconcile(
        self,
        job_id: str,
        *,
        resolution: str,
        note: str,
    ) -> dict[str, Any]:
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/jobs/{job_id}/reconcile",
            payload={"resolution": resolution, "note": note},
        )
        return self._parse_json_or_raise(resp)

    def download_document(
        self,
        job: LeasedJob,
        *,
        max_bytes: int = 5 * 1024 * 1024,
        dest_dir: Path | None = None,
    ) -> Path:
        """Issue a single-use download token, download document, and verify SHA-256."""
        tok_resp = self._signed_request(
            "POST",
            f"/api/v1/agent/jobs/{job.job_id}/download-token",
            payload={},
            extra_headers={"X-Lease-Token": job.lease_token},
        )
        tok_data = self._parse_json_or_raise(tok_resp)
        download_token = str(tok_data["downloadToken"])
        download_path = str(tok_data["downloadPath"])

        doc_resp = self._signed_request(
            "GET",
            download_path,
            extra_headers={
                "X-Lease-Token": job.lease_token,
                "X-Download-Token": download_token,
            },
        )
        if doc_resp.status_code >= 400:
            self._parse_json_or_raise(doc_resp)

        raw = doc_resp.content
        if len(raw) == 0:
            raise AgentClientError(422, "EMPTY_FILE", "Downloaded document is empty.")
        if len(raw) > max_bytes:
            raise AgentClientError(
                413,
                "FILE_TOO_LARGE",
                f"Downloaded document exceeds limit ({max_bytes} bytes).",
            )

        actual_sha = sha256_hex_bytes(raw)
        if actual_sha.lower() != job.document_sha256.lower():
            raise AgentClientError(
                409,
                "DOCUMENT_HASH_MISMATCH",
                "Downloaded PDF SHA-256 does not match immutable order snapshot.",
            )

        target_dir = dest_dir if dest_dir is not None else Path(tempfile.gettempdir())
        target_dir.mkdir(parents=True, exist_ok=True)
        out_path = target_dir / f"printflow_{job.job_id}.pdf"
        out_path.write_bytes(raw)
        return out_path

    # ------------------------------------------------------------------
    # M7.2.1 Authenticated Locker Command Bridge (reuses M4 HMAC auth)
    # ------------------------------------------------------------------

    def poll_locker_command(self) -> dict[str, Any] | None:
        resp = self._signed_request("POST", "/api/v1/agent/lockers/poll", payload={})
        data = self._parse_json_or_raise(resp)
        if not data.get("command"):
            return None
        return {"command": data["command"], "leaseToken": data["leaseToken"]}

    def acknowledge_locker_command(self, command_id: str) -> dict[str, Any]:
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/lockers/commands/{command_id}/acknowledge",
            payload={},
        )
        return self._parse_json_or_raise(resp)

    def complete_locker_command(self, command_id: str) -> dict[str, Any]:
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/lockers/commands/{command_id}/complete",
            payload={},
        )
        return self._parse_json_or_raise(resp)

    def fail_locker_command(
        self,
        command_id: str,
        *,
        status: str = "UNKNOWN",
        error_code: str = "LOCKER_ERROR",
        error_message: str = "Simulated locker command failed.",
    ) -> dict[str, Any]:
        resp = self._signed_request(
            "POST",
            f"/api/v1/agent/lockers/commands/{command_id}/fail",
            payload={
                "status": status,
                "errorCode": error_code,
                "errorMessage": error_message,
            },
        )
        return self._parse_json_or_raise(resp)

    def report_locker_door_event(
        self,
        compartment_id: str,
        event_type: str,
    ) -> dict[str, Any]:
        resp = self._signed_request(
            "POST",
            "/api/v1/agent/lockers/door-event",
            payload={"compartmentId": compartment_id, "eventType": event_type},
        )
        return self._parse_json_or_raise(resp)
