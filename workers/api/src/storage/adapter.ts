/**
 * Common private document storage adapter interface for PrintFlow.
 *
 * Implemented by:
 * - PrivateR2Storage (local/future R2 compatibility)
 * - KvDocumentStorage (M6.2 R2-free AES-GCM-256 encrypted short-TTL KV staging)
 */

export type StorageBackendKind = 'r2' | 'kv';

export interface StoredObjectMeta {
  key: string;
  size: number;
  contentType?: string;
  sha256Hex?: string;
  shopId?: string;
  documentId?: string;
}

export interface PutObjectOptions {
  contentType: string;
  sha256Hex: string;
  shopId: string;
  documentId: string;
  /** Optional TTL in seconds (used by KV staging buffer; ignored by R2). */
  ttlSeconds?: number;
  /** Optional explicit max byte size enforced by the storage adapter. */
  maxBytes?: number;
}

export type StorageErrorCode =
  | 'ENCRYPTION_CONFIG_MISSING'
  | 'DECRYPTION_FAILED'
  | 'CORRUPTED_CIPHERTEXT'
  | 'FILE_TOO_LARGE'
  | 'SHA256_MISMATCH'
  | 'QUOTA_EXHAUSTED'
  | 'PERSISTENCE_FAILED';

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
  }
}

export interface DocumentStorageAdapter {
  readonly backend: StorageBackendKind;
  putObject(key: string, bytes: Uint8Array, options: PutObjectOptions): Promise<StoredObjectMeta>;
  headObject(key: string): Promise<StoredObjectMeta | null>;
  getObjectBytes(key: string): Promise<Uint8Array | null>;
  deleteObject(key: string): Promise<void>;
}
