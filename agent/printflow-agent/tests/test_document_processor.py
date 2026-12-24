"""Tests for M3 LocalPdfDocumentProcessor reusing M1 PdfValidator."""

from __future__ import annotations

from hashlib import sha256
from pathlib import Path

from pypdf import PdfWriter

from src.conversion.processor import LocalPdfDocumentProcessor


def _make_pdf(path: Path, pages: int = 2, password: str | None = None) -> Path:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=595, height=842)
    if password:
        writer.encrypt(password)
    with path.open("wb") as handle:
        writer.write(handle)
    return path


def test_processor_validates_pdf_and_matches_sha256(tmp_path: Path) -> None:
    pdf = _make_pdf(tmp_path / "notes.pdf", pages=4)
    digest = sha256(pdf.read_bytes()).hexdigest()

    result = LocalPdfDocumentProcessor().process_document(
        "doc_123", pdf, expected_sha256=digest
    )
    assert result.status == "VALIDATED"
    assert result.page_count == 4
    assert result.document_sha256 == digest
    assert len(result.page_dimensions) == 4
    assert result.is_encrypted is False


def test_processor_rejects_sha256_mismatch(tmp_path: Path) -> None:
    pdf = _make_pdf(tmp_path / "notes.pdf", pages=1)
    result = LocalPdfDocumentProcessor().process_document(
        "doc_456", pdf, expected_sha256="0" * 64
    )
    assert result.status == "REJECTED"
    assert result.error_code == "SHA256_MISMATCH"
    assert result.page_count is None


def test_processor_rejects_encrypted_pdf(tmp_path: Path) -> None:
    pdf = _make_pdf(tmp_path / "secret.pdf", pages=1, password="lock")
    result = LocalPdfDocumentProcessor().process_document("doc_enc", pdf)
    assert result.status == "REJECTED"
    assert result.is_encrypted is True
    assert result.error_code == "ENCRYPTED_PDF"


def test_processor_rejects_corrupted_and_empty_pdf(tmp_path: Path) -> None:
    corrupt = tmp_path / "bad.pdf"
    corrupt.write_bytes(b"%PDF-1.7\n<< broken")
    r_bad = LocalPdfDocumentProcessor().process_document("doc_bad", corrupt)
    assert r_bad.status == "REJECTED"
    assert r_bad.error_code in {"CORRUPTED_PDF", "EMPTY_PDF"}

    empty = tmp_path / "empty.pdf"
    empty.write_bytes(b"")
    r_empty = LocalPdfDocumentProcessor().process_document("doc_empty", empty)
    assert r_empty.status == "REJECTED"
    assert r_empty.error_code == "EMPTY_FILE"


def test_processor_rejects_unsupported_office_extension_honestly(tmp_path: Path) -> None:
    docx = tmp_path / "report.docx"
    docx.write_bytes(b"PK\x03\x04fake-ooxml")
    result = LocalPdfDocumentProcessor().process_document("doc_docx", docx)
    assert result.status == "REJECTED"
    assert result.error_code == "UNSUPPORTED_AUTHORITATIVE_FORMAT"
