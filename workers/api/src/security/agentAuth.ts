/**
 * Per-station HMAC-SHA256 request signing & AES-GCM-256 credential envelope helpers.
 *
 * Canonical request string (MUST match Python `src/security/hmac_auth.py` byte-for-byte):
 *
 *   <METHOD_UPPER>\n<PATH_ONLY>\n<UNIX_TIMESTAMP_SEC>\n<NONCE>\n<BODY_SHA256_LOWER_HEX>
 */

import { sha256HexText, timingSafeEqualHex } from './crypto';

export const MAX_AGENT_CLOCK_SKEW_SECONDS = 300; // ±5 minutes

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

function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Generate a CSPRNG station credential secret (shown ONCE on enroll/rotate). */
export function generateStationSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `pfsec_${bytesToBase64Url(bytes)}`;
}

/** Generate a CSPRNG job lease token (stored hashed in D1). */
export function generateLeaseToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `pflse_${bytesToBase64Url(bytes)}`;
}

/** Generate a CSPRNG short-lived single-use download token (stored hashed in D1). */
export function generateDownloadToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `pfdwn_${bytesToBase64Url(bytes)}`;
}

/** Build the exact canonical request string shared with Python. */
export function buildCanonicalRequest(params: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  bodySha256: string;
}): string {
  const cleanMethod = params.method.trim().toUpperCase();
  const cleanPath = params.path.split('?')[0] ?? params.path;
  return [
    cleanMethod,
    cleanPath,
    params.timestamp.trim(),
    params.nonce.trim(),
    params.bodySha256.trim().toLowerCase(),
  ].join('\n');
}

/** Compute lowercase HMAC-SHA256 hex signature. */
export async function computeHmacSha256Hex(message: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

/** Verify lowercase HMAC-SHA256 hex signature in constant time. */
export async function verifyStationSignature(params: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  bodySha256: string;
  signatureHex: string;
  secret: string;
}): Promise<boolean> {
  if (!params.signatureHex || !params.secret) return false;
  const canonical = buildCanonicalRequest(params);
  const expected = await computeHmacSha256Hex(canonical, params.secret);
  return timingSafeEqualHex(expected, params.signatureHex.trim().toLowerCase());
}

/** Verify timestamp is an integer unix epoch second within allowed clock skew. */
export function isTimestampFresh(
  timestampHeader: string,
  nowMs: number = Date.now(),
  maxSkewSeconds: number = MAX_AGENT_CLOCK_SKEW_SECONDS,
): boolean {
  if (!/^\d{10}$/.test(timestampHeader.trim())) return false;
  const tsSeconds = Number.parseInt(timestampHeader.trim(), 10);
  const nowSeconds = Math.floor(nowMs / 1000);
  return Math.abs(nowSeconds - tsSeconds) <= maxSkewSeconds;
}

async function deriveAesKey(masterSecret: string): Promise<CryptoKey> {
  const digestHex = await sha256HexText(masterSecret);
  const rawKey = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    rawKey[i] = Number.parseInt(digestHex.slice(i * 2, i * 2 + 2), 16);
  }
  return crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/** Encrypt station HMAC secret with AES-GCM-256 so plaintext is NEVER stored in D1. */
export async function encryptStationSecret(
  plaintextSecret: string,
  masterSecret: string,
): Promise<string> {
  const key = await deriveAesKey(masterSecret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const cipherBuffer = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintextSecret),
  );
  return `v1:${bytesToBase64Url(iv)}:${bytesToBase64Url(new Uint8Array(cipherBuffer))}`;
}

/** Decrypt station HMAC secret for server-side signature verification. */
export async function decryptStationSecret(
  ciphertextEnvelope: string,
  masterSecret: string,
): Promise<string> {
  const parts = ciphertextEnvelope.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    throw new Error('Invalid station credential ciphertext format.');
  }
  const iv = base64UrlToBytes(parts[1]!);
  const ciphertext = base64UrlToBytes(parts[2]!);
  const key = await deriveAesKey(masterSecret);
  const plainBuffer = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    ciphertext as BufferSource,
  );
  return new TextDecoder().decode(plainBuffer);
}
