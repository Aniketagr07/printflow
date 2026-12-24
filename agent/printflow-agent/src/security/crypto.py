"""Interface placeholders for request signing and token verification (M0)."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Mapping


class RequestSigner(ABC):
    """Contract for signing outbound agent requests to the PrintFlow backend."""

    @abstractmethod
    def sign_request(
        self,
        method: str,
        path: str,
        body: bytes,
        timestamp: str,
    ) -> dict[str, str]:
        """Return authentication headers for an outbound HTTP request."""


class TokenVerifier(ABC):
    """Contract for verifying signed tokens issued by the PrintFlow backend."""

    @abstractmethod
    def verify_token(self, token: str) -> Mapping[str, object]:
        """Validate a token and return its verified claims."""
