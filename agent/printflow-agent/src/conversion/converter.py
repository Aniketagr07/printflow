"""Interface for LibreOffice headless conversion, PDF validation, and image conversion."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True, slots=True)
class PdfValidationResult:
    """Result of validating a PDF file prior to printing."""

    is_valid: bool
    page_count: int = 0
    error: str | None = None


@dataclass(frozen=True, slots=True)
class ConversionResult:
    """Result of converting a source document or image to a printable PDF."""

    source_path: Path
    output_path: Path
    page_count: int = 0


class DocumentConverter(ABC):
    """Contract for document preparation prior to spooling.

    M0 defines the interface only; LibreOffice subprocess execution and image
    rasterization are implemented in a later milestone.
    """

    @abstractmethod
    def office_to_pdf(self, source_path: Path, output_dir: Path) -> ConversionResult:
        """Convert an Office document to PDF using LibreOffice headless mode."""

    @abstractmethod
    def image_to_pdf(self, source_path: Path, output_path: Path) -> ConversionResult:
        """Convert an image file into a printable PDF document."""

    @abstractmethod
    def validate_pdf(self, pdf_path: Path) -> PdfValidationResult:
        """Validate PDF structure and extract page count."""
