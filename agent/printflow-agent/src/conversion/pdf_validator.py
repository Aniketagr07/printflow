"""Read-only PDF inspection and validation service using pypdf."""

from __future__ import annotations

from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import Path

from pypdf import PdfReader
from pypdf.errors import PdfReadError

PDF_MAGIC_HEADER = b"%PDF-"
HASH_CHUNK_SIZE = 65536


@dataclass(frozen=True, slots=True)
class PageDimension:
    """Dimensions of a single PDF page in PostScript points (1/72 inch)."""

    page: int
    width_pt: float
    height_pt: float

    def to_dict(self) -> dict[str, object]:
        return {
            "page": self.page,
            "width_pt": self.width_pt,
            "height_pt": self.height_pt,
        }


@dataclass(frozen=True, slots=True)
class PdfInspectionResult:
    """Structured result of inspecting a local PDF document."""

    path: str
    is_valid: bool
    file_size_bytes: int = 0
    sha256: str | None = None
    page_count: int = 0
    is_encrypted: bool = False
    page_dimensions: tuple[PageDimension, ...] = field(default_factory=tuple)
    error_code: str | None = None
    error_message: str | None = None

    def to_dict(self) -> dict[str, object]:
        return {
            "path": self.path,
            "is_valid": self.is_valid,
            "file_size_bytes": self.file_size_bytes,
            "sha256": self.sha256,
            "page_count": self.page_count,
            "is_encrypted": self.is_encrypted,
            "page_dimensions": [pd.to_dict() for pd in self.page_dimensions],
            "error_code": self.error_code,
            "error_message": self.error_message,
        }


class PdfValidator:
    """Validates PDF files safely without modifying them or executing scripts."""

    def __init__(
        self,
        max_size_bytes: int = 50 * 1024 * 1024,
        max_pages: int = 500,
    ) -> None:
        if max_size_bytes <= 0:
            raise ValueError("max_size_bytes must be positive")
        if max_pages <= 0:
            raise ValueError("max_pages must be positive")
        self.max_size_bytes = max_size_bytes
        self.max_pages = max_pages

    def inspect(self, pdf_path: str | Path) -> PdfInspectionResult:
        raw = str(pdf_path)
        if not raw or not raw.strip() or "\x00" in raw:
            return PdfInspectionResult(
                path=raw,
                is_valid=False,
                error_code="INVALID_PATH",
                error_message="PDF path must be a non-empty string without null bytes.",
            )

        path = Path(raw).expanduser().resolve()
        path_str = str(path)

        if not path.exists():
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                error_code="FILE_NOT_FOUND",
                error_message=f"PDF file not found: {path_str}",
            )

        if not path.is_file():
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                error_code="NOT_A_FILE",
                error_message=f"Path is not a regular file: {path_str}",
            )

        try:
            file_size_bytes = path.stat().st_size
        except OSError as exc:
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                error_code="FILE_UNREADABLE",
                error_message=f"Unable to stat PDF file: {exc}",
            )

        if file_size_bytes == 0:
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                file_size_bytes=0,
                error_code="EMPTY_FILE",
                error_message="PDF file is empty (0 bytes).",
            )

        if file_size_bytes > self.max_size_bytes:
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                file_size_bytes=file_size_bytes,
                error_code="FILE_TOO_LARGE",
                error_message=(
                    f"PDF file size ({file_size_bytes} bytes) exceeds limit "
                    f"({self.max_size_bytes} bytes)."
                ),
            )

        hasher = sha256()
        first_bytes = b""
        try:
            with path.open("rb") as handle:
                while chunk := handle.read(HASH_CHUNK_SIZE):
                    if not first_bytes:
                        first_bytes = chunk[: len(PDF_MAGIC_HEADER)]
                    hasher.update(chunk)
        except OSError as exc:
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                file_size_bytes=file_size_bytes,
                error_code="FILE_UNREADABLE",
                error_message=f"Unable to read PDF file: {exc}",
            )

        digest = hasher.hexdigest()

        if not first_bytes.startswith(PDF_MAGIC_HEADER):
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                file_size_bytes=file_size_bytes,
                sha256=digest,
                error_code="INVALID_HEADER",
                error_message="File does not begin with a valid %PDF- signature.",
            )

        try:
            reader = PdfReader(path_str, strict=False)
            if reader.is_encrypted:
                return PdfInspectionResult(
                    path=path_str,
                    is_valid=False,
                    file_size_bytes=file_size_bytes,
                    sha256=digest,
                    is_encrypted=True,
                    error_code="ENCRYPTED_PDF",
                    error_message="Encrypted PDFs cannot be printed without prior decryption.",
                )

            page_count = len(reader.pages)
            if page_count == 0:
                return PdfInspectionResult(
                    path=path_str,
                    is_valid=False,
                    file_size_bytes=file_size_bytes,
                    sha256=digest,
                    page_count=0,
                    error_code="EMPTY_PDF",
                    error_message="PDF contains zero pages.",
                )

            if page_count > self.max_pages:
                return PdfInspectionResult(
                    path=path_str,
                    is_valid=False,
                    file_size_bytes=file_size_bytes,
                    sha256=digest,
                    page_count=page_count,
                    error_code="PAGE_LIMIT_EXCEEDED",
                    error_message=(
                        f"PDF page count ({page_count}) exceeds limit ({self.max_pages})."
                    ),
                )

            dimensions = tuple(
                PageDimension(
                    page=index + 1,
                    width_pt=round(float(page.mediabox.width), 2),
                    height_pt=round(float(page.mediabox.height), 2),
                )
                for index, page in enumerate(reader.pages)
            )
        except OSError as exc:
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                file_size_bytes=file_size_bytes,
                sha256=digest,
                error_code="FILE_UNREADABLE",
                error_message=f"Unable to read PDF file: {exc}",
            )
        except (PdfReadError, Exception) as exc:
            return PdfInspectionResult(
                path=path_str,
                is_valid=False,
                file_size_bytes=file_size_bytes,
                sha256=digest,
                error_code="CORRUPTED_PDF",
                error_message=f"PDF structure is invalid or corrupted: {exc}",
            )

        return PdfInspectionResult(
            path=path_str,
            is_valid=True,
            file_size_bytes=file_size_bytes,
            sha256=digest,
            page_count=page_count,
            is_encrypted=False,
            page_dimensions=dimensions,
        )
