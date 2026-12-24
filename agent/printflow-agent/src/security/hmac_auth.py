"""Cross-language HMAC-SHA256 request signing for the PrintFlow Windows agent.

Canonical request string (MUST match TypeScript `workers/api/src/security/agentAuth.ts` byte-for-byte):

    <METHOD_UPPER>\n<PATH_ONLY>\n<UNIX_TIMESTAMP_SEC>\n<NONCE>\n<BODY_SHA256_LOWER_HEX>
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
import time


def sha256_hex_bytes(data: bytes) -> str:
    """Return lowercase SHA-256 hex digest for raw request body bytes."""
    return hashlib.sha256(data).hexdigest()


def build_canonical_request(
    *,
    method: str,
    path: str,
    timestamp: str,
    nonce: str,
    body_sha256: str,
) -> str:
    """Build the canonical HMAC input matching the Worker implementation."""
    clean_method = method.strip().upper()
    clean_path = path.split("?", 1)[0]
    return "\n".join(
        [
            clean_method,
            clean_path,
            timestamp.strip(),
            nonce.strip(),
            body_sha256.strip().lower(),
        ]
    )


def sign_request(
    *,
    method: str,
    path: str,
    timestamp: str,
    nonce: str,
    body_bytes: bytes,
    secret: str,
) -> tuple[str, str]:
    """Return ``(body_sha256_hex, signature_hex)`` for an outgoing agent request."""
    body_hash = sha256_hex_bytes(body_bytes)
    canonical = build_canonical_request(
        method=method,
        path=path,
        timestamp=timestamp,
        nonce=nonce,
        body_sha256=body_hash,
    )
    signature = hmac.new(
        secret.encode("utf-8"),
        canonical.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return body_hash, signature


def build_signed_headers(
    *,
    station_id: str,
    credential_id: str,
    secret: str,
    method: str,
    path: str,
    body_bytes: bytes,
    timestamp: str | None = None,
    nonce: str | None = None,
) -> dict[str, str]:
    """Construct complete authenticated HTTP headers for a PrintFlow API call."""
    ts = timestamp if timestamp is not None else str(int(time.time()))
    req_nonce = nonce if nonce is not None else secrets.token_urlsafe(18)
    body_hash, signature = sign_request(
        method=method,
        path=path,
        timestamp=ts,
        nonce=req_nonce,
        body_bytes=body_bytes,
        secret=secret,
    )
    return {
        "X-Station-Id": station_id,
        "X-Credential-Id": credential_id,
        "X-Request-Timestamp": ts,
        "X-Request-Nonce": req_nonce,
        "X-Body-SHA256": body_hash,
        "X-Station-Signature": signature,
    }
