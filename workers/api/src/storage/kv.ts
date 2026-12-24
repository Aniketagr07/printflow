/**
 * Private Cloudflare Workers KV document staging adapter (M6.2 R2-Free).
 *
 * Security invariants:
 * - Every PDF is encrypted with AES-GCM-256 BEFORE leaving the Worker isolate.
 * - Fresh 96-bit CSPRNG IV per putObject() call; NEVER reuses nonces.
 * - Storage key is bound as AES-GCM Additional Authenticated Data (AAD) so
 *   ciphertext cannot be transplanted across keys.
 * - Missing or weak encryption key fails closed (ENCRYPTION_CONFIG_MISSING);
 *   NEVER falls back to plaintext storage.
 * - Short TTL (`expirationTtl`) purges staged documents automatically without
 *   consuming KV's 1,000 deletes/day free-tier quota.
 * - No key material or plaintext document bytes are ever logged.
 */

import {
  type DocumentStorageAdapter,
  type PutObjectOptions,
  StorageError,
  type StoredObjectMeta,
} from './adapter';

const ENVELOPE_MAGIC = new Uint8Array([0x50, 0x46, 0x4b, 0x31]); // "PFK1"
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const MIN_ENVELOPE_BYTES = ENVELOPE_MAGIC.byteLength + IV_LENGTH_BYTES + AUTH_TAG_LENGTH_BYTES;
const DEFAULT_KV_TTL_SECONDS = 3600;
const DEFAULT_KV_MAX_OBJECT_BYTES = 5 * 1024 * 1024;
const MIN_SECRET_LENGTH = 16;

interface KvDocumentMetadata {
  contentType: string;
  size: number;
  sha256Hex: string;
  shopId: string;
  documentId: string;
  encrypted: true;
  format: 'PFK1';
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function deriveAesKey(rawSecret: string | undefined): Promise<CryptoKey> {
  const trimmed = rawSecret?.trim() ?? '';
  if (trimmed.length < MIN_SECRET_LENGTH) {
    throw new StorageError(
      'ENCRYPTION_CONFIG_MISSING',
      `DOCUMENT_ENCRYPTION_KEY must be configured with at least ${MIN_SECRET_LENGTH} characters.`,
    );
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`printflow-kv-doc-key-v1:${trimmed}`),
  );
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

function hasEnvelopeMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MIN_ENVELOPE_BYTES) return false;
  for (let i = 0; i < ENVELOPE_MAGIC.byteLength; i++) {
    if (bytes[i] !== ENVELOPE_MAGIC[i]) return false;
  }
  return true;
}

export class KvDocumentStorage implements DocumentStorageAdapter {
  readonly backend = 'kv' as const;

  constructor(
    private readonly kv: KVNamespace,
    private readonly encryptionSecret: string | undefined,
    private readonly defaultTtlSeconds: number = DEFAULT_KV_TTL_SECONDS,
  ) {
    if (!encryptionSecret || encryptionSecret.trim().length < MIN_SECRET_LENGTH) {
      throw new StorageError(
        'ENCRYPTION_CONFIG_MISSING',
        `DOCUMENT_ENCRYPTION_KEY must be configured with at least ${MIN_SECRET_LENGTH} characters.`,
      );
    }
  }

  async putObject(
    key: string,
    bytes: Uint8Array,
    options: PutObjectOptions,
  ): Promise<StoredObjectMeta> {
    const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_KV_MAX_OBJECT_BYTES));
    if (bytes.byteLength > maxBytes) {
      throw new StorageError(
        'FILE_TOO_LARGE',
        `Document size (${bytes.byteLength} bytes) exceeds storage limit (${maxBytes} bytes).`,
      );
    }
    const aesKey = await deriveAesKey(this.encryptionSecret);
    const iv = new Uint8Array(IV_LENGTH_BYTES);
    crypto.getRandomValues(iv);

    const aad = new TextEncoder().encode(key);
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        aesKey,
        toArrayBuffer(bytes),
      ),
    );

    const envelope = new Uint8Array(ENVELOPE_MAGIC.byteLength + iv.byteLength + ciphertext.byteLength);
    envelope.set(ENVELOPE_MAGIC, 0);
    envelope.set(iv, ENVELOPE_MAGIC.byteLength);
    envelope.set(ciphertext, ENVELOPE_MAGIC.byteLength + iv.byteLength);

    const metadata: KvDocumentMetadata = {
      contentType: options.contentType,
      size: bytes.byteLength,
      sha256Hex: options.sha256Hex.toLowerCase(),
      shopId: options.shopId,
      documentId: options.documentId,
      encrypted: true,
      format: 'PFK1',
    };

    const ttl = Math.max(60, Math.floor(options.ttlSeconds ?? this.defaultTtlSeconds));
    try {
      await this.kv.put(key, toArrayBuffer(envelope), {
        expirationTtl: ttl,
        metadata,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'KV write failed';
      if (/quota|limit|429/i.test(msg)) {
        throw new StorageError('QUOTA_EXHAUSTED', 'KV storage write quota exceeded.');
      }
      throw new StorageError('PERSISTENCE_FAILED', 'Failed to persist encrypted document to KV.');
    }

    return {
      key,
      size: bytes.byteLength,
      contentType: options.contentType,
      sha256Hex: metadata.sha256Hex,
      shopId: options.shopId,
      documentId: options.documentId,
    };
  }

  async headObject(key: string): Promise<StoredObjectMeta | null> {
    const result = await this.kv.getWithMetadata<KvDocumentMetadata>(key, { type: 'arrayBuffer' });
    if (!result.value || !result.metadata) return null;
    if (!result.metadata.encrypted || result.metadata.format !== 'PFK1') {
      throw new StorageError('CORRUPTED_CIPHERTEXT', 'Stored KV object is missing encryption envelope metadata.');
    }
    return {
      key,
      size: result.metadata.size,
      contentType: result.metadata.contentType,
      sha256Hex: result.metadata.sha256Hex,
      shopId: result.metadata.shopId,
      documentId: result.metadata.documentId,
    };
  }

  async getObjectBytes(key: string): Promise<Uint8Array | null> {
    const result = await this.kv.getWithMetadata<KvDocumentMetadata>(key, { type: 'arrayBuffer' });
    if (!result.value) return null;

    if (!result.metadata || !result.metadata.encrypted || result.metadata.format !== 'PFK1') {
      throw new StorageError(
        'CORRUPTED_CIPHERTEXT',
        'Stored KV object is not a valid encrypted PFK1 envelope.',
      );
    }

    const envelope = new Uint8Array(result.value);
    if (!hasEnvelopeMagic(envelope)) {
      throw new StorageError(
        'CORRUPTED_CIPHERTEXT',
        'Stored KV object envelope header is missing or corrupted.',
      );
    }

    const ivStart = ENVELOPE_MAGIC.byteLength;
    const ctStart = ivStart + IV_LENGTH_BYTES;
    const iv = envelope.subarray(ivStart, ctStart);
    const ciphertext = envelope.subarray(ctStart);
    const aad = new TextEncoder().encode(key);

    const aesKey = await deriveAesKey(this.encryptionSecret);
    let plaintext: Uint8Array;
    try {
      const decrypted = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        aesKey,
        toArrayBuffer(ciphertext),
      );
      plaintext = new Uint8Array(decrypted);
    } catch {
      throw new StorageError(
        'DECRYPTION_FAILED',
        'Encrypted document failed AES-GCM authentication or decryption.',
      );
    }

    if (plaintext.byteLength !== result.metadata.size) {
      throw new StorageError(
        'CORRUPTED_CIPHERTEXT',
        'Decrypted document size does not match stored metadata.',
      );
    }

    return plaintext;
  }

  async deleteObject(key: string): Promise<void> {
    await this.kv.delete(key);
  }
}
