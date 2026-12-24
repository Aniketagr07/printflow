/**
 * Magic-byte file signature screening for PrintFlow M2 uploads.
 *
 * Security notice:
 * - Never trust client-supplied filenames or Content-Type headers alone.
 * - Magic-byte screening confirms initial file signatures ONLY; it does NOT
 *   prove a PDF or OOXML document is structurally valid, unencrypted, or free of
 *   malicious payloads. Full structural parsing happens later in the isolated
 *   agent preflight stage (M1 `PdfValidator` / LibreOffice sandbox).
 */

export const ALLOWED_UPLOAD_MIME_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const;

export type AllowedUploadMimeType = (typeof ALLOWED_UPLOAD_MIME_TYPES)[number];

export const OOXML_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = new Uint8Array([0xff, 0xd8, 0xff]);
const ZIP_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04]); // PK\x03\x04 (OOXML container)

export interface SignatureCheckResult {
  ok: boolean;
  detectedMimeType: string | null;
  reason?: string;
}

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

export function detectSignatureMime(bytes: Uint8Array): string | null {
  if (startsWithBytes(bytes, PDF_MAGIC)) return 'application/pdf';
  if (startsWithBytes(bytes, PNG_MAGIC)) return 'image/png';
  if (startsWithBytes(bytes, JPEG_MAGIC)) return 'image/jpeg';
  if (startsWithBytes(bytes, ZIP_MAGIC)) return 'application/zip';
  return null;
}

export function verifyFileSignature(
  bytes: Uint8Array,
  expectedMimeType: AllowedUploadMimeType,
): SignatureCheckResult {
  if (bytes.length === 0) {
    return {
      ok: false,
      detectedMimeType: null,
      reason: 'Uploaded file is empty.',
    };
  }

  const detected = detectSignatureMime(bytes);
  if (!detected) {
    return {
      ok: false,
      detectedMimeType: null,
      reason: 'File header does not match any supported document signature.',
    };
  }

  if (OOXML_MIME_TYPES.has(expectedMimeType)) {
    if (detected === 'application/zip') {
      return { ok: true, detectedMimeType: expectedMimeType };
    }
    return {
      ok: false,
      detectedMimeType: detected,
      reason: `Expected OOXML container signature for ${expectedMimeType}, detected ${detected}.`,
    };
  }

  if (detected !== expectedMimeType) {
    return {
      ok: false,
      detectedMimeType: detected,
      reason: `Expected signature for ${expectedMimeType}, detected ${detected}.`,
    };
  }

  return { ok: true, detectedMimeType: detected };
}
