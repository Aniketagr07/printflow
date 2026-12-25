/**
 * Cryptographic helpers for upload tokens, object keys, and filename sanitization.
 * Uses Web Crypto APIs supported natively in Cloudflare Workers and Node.js 20+.
 */

const TOKEN_BYTE_LENGTH = 32; // 256-bit entropy

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** Generate a CSPRNG opaque bearer upload token (never log or store raw). */
export function generateUploadToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTE_LENGTH);
  crypto.getRandomValues(bytes);
  return `pfup_${bytesToBase64Url(bytes)}`;
}

/** Generate a CSPRNG individual student order access token (never log or store raw). */
export function generateOrderAccessToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTE_LENGTH);
  crypto.getRandomValues(bytes);
  return `pford_${bytesToBase64Url(bytes)}`;
}

/** Generate a CSPRNG single-use smart collection token (256-bit entropy; never log or store raw). */
export function generateCollectionToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTE_LENGTH);
  crypto.getRandomValues(bytes);
  return `pfcol_${bytesToBase64Url(bytes)}`;
}

/** Generate an opaque prefixed identifier using Web Crypto UUIDv4. */
export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

/** Compute lowercase SHA-256 hex digest of UTF-8 text. */
export async function sha256HexText(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

/** Compute lowercase SHA-256 hex digest of raw bytes. */
export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return bytesToHex(new Uint8Array(digest));
}

/** Constant-time equality comparison for equal-length ASCII hex digests. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i += 1) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Extract Bearer token from an Authorization header.
 * Returns null if missing, malformed, or empty.
 */
export function extractBearerToken(headerValue: string | undefined): string | null {
  if (!headerValue) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(headerValue.trim());
  return match && match[1] ? match[1] : null;
}

/**
 * Build an unguessable, shop-isolated private R2 object key.
 * NEVER incorporates user-supplied filenames or path segments.
 */
export function buildPrivateObjectKey(shopId: string, documentId: string): string {
  const randomSuffix = crypto.randomUUID().replace(/-/g, '');
  const safeShop = shopId.replace(/[^A-Za-z0-9_-]/g, '');
  const safeDoc = documentId.replace(/[^A-Za-z0-9_-]/g, '');
  return `shops/${safeShop}/docs/${safeDoc}/${randomSuffix}`;
}

/**
 * Sanitize a user-supplied filename strictly for display metadata.
 * Strips directory components, control chars, and path traversal tokens.
 */
export function sanitizeDisplayName(rawName: string): string {
  const withoutDirs = rawName.split(/[\\/]/).pop() ?? 'document';
  const cleaned = withoutDirs
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\.\.+/g, '.')
    .trim();
  if (!cleaned) return 'document';
  return cleaned.slice(0, 200);
}
