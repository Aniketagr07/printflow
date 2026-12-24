/**
 * Selects the active private document storage backend from Worker bindings.
 *
 * Priority:
 * 1. `DOCUMENTS_KV` (M6.2 R2-free encrypted short-TTL staging buffer)
 * 2. `DOCUMENTS_BUCKET` (legacy/local R2 compatibility)
 *
 * Security rule: if `DOCUMENTS_KV` is bound without a valid
 * `DOCUMENT_ENCRYPTION_KEY`, KvDocumentStorage throws ENCRYPTION_CONFIG_MISSING
 * and never falls back to plaintext storage.
 */

import type { Bindings } from '../types';
import type { DocumentStorageAdapter } from './adapter';
import { KvDocumentStorage } from './kv';
import { PrivateR2Storage } from './r2';

const DEFAULT_KV_STAGING_TTL_SECONDS = 3600;

export function getKvStagingTtlSeconds(env: Bindings): number {
  const parsed = Number.parseInt(env.KV_STAGING_TTL_SECONDS ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 60 ? parsed : DEFAULT_KV_STAGING_TTL_SECONDS;
}

export function resolveDocumentStorage(env: Bindings): DocumentStorageAdapter | null {
  if (env.DOCUMENTS_KV) {
    return new KvDocumentStorage(
      env.DOCUMENTS_KV,
      env.DOCUMENT_ENCRYPTION_KEY,
      getKvStagingTtlSeconds(env),
    );
  }
  if (env.DOCUMENTS_BUCKET) {
    return new PrivateR2Storage(env.DOCUMENTS_BUCKET);
  }
  return null;
}
