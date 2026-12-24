"""Automated tests for M1.2 PDF validation and inspection."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path

from pypdf import PdfWriter

from src.conversion.pdf_validator import PdfValidator


def _write_pdf(
    path: Path,
    *,
    pages: int = 1,
    width: float = 595,
    height: float = 842,
    password: str | None = None,
) -> Path:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=width, height=height)
    if password is not None:
        writer.encrypt(password)
    with path.open("wb") as handle:
        writer.write(handle)
    return path


def test_valid_pdf_and_dimensions(tmp_path: Path) -> None:
    pdf = _write_pdf(tmp_path / "valid.pdf", pages=3, width=595, height=842)
    expected_sha = sha256(pdf.read_bytes()).hexdigest()

    validator = PdfValidator()
    result = validator.inspect(pdf)

    assert result.is_valid is True
    assert result.page_count == 3
    assert result.is_encrypted is False
    assert result.sha256 == expected_sha
    assert result.file_size_bytes == pdf.stat().st_size
    assert len(result.page_dimensions) == 3
    assert result.page_dimensions[0].page == 1
    assert result.page_dimensions[0].width_pt == 595.0
    assert result.page_dimensions[0].height_pt == 842.0


def test_missing_file(tmp_path: Path) -> None:
    result = PdfValidator().inspect(tmp_path / "does_not_exist.pdf")
    assert result.is_valid is False
    assert result.error_code == "FILE_NOT_FOUND"


def test_empty_file(tmp_path: Path) -> None:
    empty = tmp_path / "empty.pdf"
    empty.write_bytes(b"")
    result = PdfValidator().inspect(empty)
    assert result.is_valid is False
    assert result.error_code == "EMPTY_FILE"


def test_invalid_header(tmp_path: Path) -> None:
    fake = tmp_path / "fake.pdf"
    fake.write_text("not a pdf at all", encoding="utf-8")
    result = PdfValidator().inspect(fake)
    assert result.is_valid is False
    assert result.error_code == "INVALID_HEADER"


def test_corrupted_pdf(tmp_path: Path) -> None:
    bad = tmp_path / "corrupt.pdf"
    bad.write_bytes(b"%PDF-1.7\n1 0 obj\n<< /corrupt broken bytes")
    result = PdfValidator().inspect(bad)
    assert result.is_valid is False
    assert result.error_code in {"CORRUPTED_PDF", "EMPTY_PDF"}


def test_encrypted_pdf_rejected(tmp_path: Path) -> None:
    enc = _write_pdf(tmp_path / "secret.pdf", pages=1, password="demo-password")
    result = PdfValidator().inspect(enc)
    assert result.is_valid is False
    assert result.is_encrypted is True
    assert result.error_code == "ENCRYPTED_PDF"


def test_page_limit_violation(tmp_path: Path) -> None:
    pdf = _write_pdf(tmp_path / "too_many.pdf", pages=5)
    result = PdfValidator(max_pages=3).inspect(pdf)
    assert result.is_valid is False
    assert result.error_code == "PAGE_LIMIT_EXCEEDED"
    assert result.page_count == 5


def test_file_size_violation(tmp_path: Path) -> None:
    pdf = _write_pdf(tmp_path / "large.pdf", pages=1)
    result = PdfValidator(max_size_bytes=10).inspect(pdf)
    assert result.is_valid is False
    assert result.error_code == "FILE_TOO_LARGE"
    assert result.file_size_bytes > 10


def test_sha256_covers_full_file_over_64kib(tmp_path: Path) -> None:
    pdf = _write_pdf(tmp_path / "multi_chunk.pdf", pages=2)
    # Append harmless trailing PDF comment padding past 64 KiB
    with pdf.open("ab") as handle:
        handle.write(b"\n%" + b"A" * 80000 + b"\n")
    expected_sha = sha256(pdf.read_bytes()).hexdigest()

    result = PdfValidator().inspect(pdf)
    assert result.is_valid is True
    assert result.sha256 == expected_sha
