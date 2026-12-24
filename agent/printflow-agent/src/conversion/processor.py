"""Document processing interface and local PDF processor adapter (M3).

Reuses the existing M1 ``PdfValidator`` directly — no validation logic is
duplicated. Establishes a clean ``DocumentProcessor`` contract that M4 can
connect to authenticated agent-cloud communication later.

Scope note:
    Authoritative validation in M3 is restricted to **PDF** documents.
    Office formats (DOCX/PPTX/XLSX) require sandboxed LibreOffice conversion
    and archive/ZIP-bomb hardening, which are explicitly deferred until a
    sandboxed converter stage is introduced.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

from src.conversion.pdf_validator import PageDimension, PdfValidator

SUPPORTED_AUTHORITATIVE_SUFFIXES: frozenset[str] = frozenset({".pdf"})


@dataclass(frozen=True, slots=True)
class DocumentProcessingResult:
    """Authoritative processing result suitable for storage in D1."""

    document_id: str
    status: str  # VALIDATED | REJECTED | PROCESSING_FAILED
    processor_name: str
    document_sha256: str
    page_count: int | None = None
    page_dimensions: tuple[PageDimension, ...] = field(default_factory=tuple)
    is_encrypted: bool = False
    error_code: str | None = None
    error_message: str | None = None
    processed_at: str = field(
        default_factory=lambda: datetime.now(timezone.utc).isoformat()
    )

    def to_dict(self) -> dict[str, object]:
        return {
            "documentId": self.document_id,
            "status": self.status,
            "processorName": self.processor_name,
            "documentSha256": self.document_sha256,
            "pageCount": self.page_count,
            "pageDimensions": [dim.to_dict() for dim in self.page_dimensions],
            "isEncrypted": self.is_encrypted,
            "errorCode": self.error_code,
            "errorMessage": self.error_message,
            "processedAt": self.processed_at,
        }


class DocumentProcessor(ABC):
    """Contract for authoritative document validation (local now, agent-cloud in M4)."""

    @abstractmethod
    def process_document(
        self,
        document_id: str,
        file_path: str | Path,
        *,
        expected_sha256: str | None = None,
    ) -> DocumentProcessingResult:
        """Validate a document and return its authoritative metadata."""


class LocalPdfDocumentProcessor(DocumentProcessor):
    """Local PDF processor reusing M1 ``PdfValidator`` without modifying originals."""

    PROCESSOR_NAME = "local-pypdf-validator-v1"

    def __init__(self, validator: PdfValidator | None = None) -> None:
        self.validator = validator if validator is not None else PdfValidator()

    def process_document(
        self,
        document_id: str,
        file_path: str | Path,
        *,
        expected_sha256: str | None = None,
    ) -> DocumentProcessingResult:
        path = Path(file_path)
        if path.suffix.lower() not in SUPPORTED_AUTHORITATIVE_SUFFIXES:
            return DocumentProcessingResult(
                document_id=document_id,
                status="REJECTED",
                processor_name=self.PROCESSOR_NAME,
                document_sha256=expected_sha256 or "",
                error_code="UNSUPPORTED_AUTHORITATIVE_FORMAT",
                error_message=(
                    f"Only PDF documents are supported for authoritative validation in M3 "
                    f"(got '{path.suffix or 'unknown'}')."
                ),
            )

        inspection = self.validator.inspect(path)
        if not inspection.is_valid:
            return DocumentProcessingResult(
                document_id=document_id,
                status="REJECTED",
                processor_name=self.PROCESSOR_NAME,
                document_sha256=inspection.sha256 or "",
                page_count=None,
                is_encrypted=inspection.is_encrypted,
                error_code=inspection.error_code,
                error_message=inspection.error_message,
            )

        computed_sha = inspection.sha256 or ""
        if expected_sha256 and computed_sha.lower() != expected_sha256.strip().lower():
            return DocumentProcessingResult(
                document_id=document_id,
                status="REJECTED",
                processor_name=self.PROCESSOR_NAME,
                document_sha256=computed_sha,
                page_count=None,
                error_code="SHA256_MISMATCH",
                error_message=(
                    "Computed PDF SHA-256 does not match the uploaded document hash."
                ),
            )

        return DocumentProcessingResult(
            document_id=document_id,
            status="VALIDATED",
            processor_name=self.PROCESSOR_NAME,
            document_sha256=computed_sha,
            page_count=inspection.page_count,
            page_dimensions=inspection.page_dimensions,
            is_encrypted=False,
        )
