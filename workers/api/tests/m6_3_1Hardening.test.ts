import { describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { validateRuntimeEnv } from '../src/security/envValidation';
import { StorageError } from '../src/storage/adapter';
import { KvDocumentStorage } from '../src/storage/kv';
import type { Bindings } from '../src/types';
import { createTestD1, createTestKv, seedShop } from './helpers/localBindings';

const FIVE_MIB = 5 * 1024 * 1024;
const VALID_STRONG_SECRET = 'a'.repeat(40);
const VALID_STRONG_DOC_KEY = 'b'.repeat(40);

function makeValidStagingEnv(): Bindings {
  const { db, rawDb } = createTestD1();
  const { kv } = createTestKv();
  seedShop(rawDb, 'shop_demo_local', 'DEMO-SHOP', 'Demo Shop');
  return {
    ENVIRONMENT: 'staging',
    API_VERSION: 'v1',
    APP_NAME: 'PrintFlow API (Staging)',
    CORS_ALLOWED_ORIGINS: 'https://printflow-staging.example.workers.dev',
    DB: db,
    DOCUMENTS_KV: kv,
    DOCUMENT_ENCRYPTION_KEY: VALID_STRONG_DOC_KEY,
    INTERNAL_PROCESSOR_SECRET: VALID_STRONG_SECRET,
    MOCK_PAYMENT_WEBHOOK_SECRET: 'c'.repeat(40),
    STATION_KEY_ENCRYPTION_SECRET: 'd'.repeat(40),
    MAX_UPLOAD_SIZE_BYTES: String(FIVE_MIB),
    KV_STAGING_TTL_SECONDS: '3600',
    DAILY_KV_WRITE_LIMIT: '800',
  };
}

describe('M6.3.1 Staging Configuration Hardening', () => {
  it('rejects placeholder secrets, missing keys, wildcard CORS & missing bindings in staging/production without leaking values', async () => {
    const valid = makeValidStagingEnv();
    expect(validateRuntimeEnv(valid)).toEqual({ ok: true });

    const placeholderEnv: Bindings = {
      ...valid,
      INTERNAL_PROCESSOR_SECRET: 'local-dev-only-processor-secret-change-me',
      DOCUMENT_ENCRYPTION_KEY: 'local-dev-only-doc-encryption-key-change-me',
    };
    const app = createApp();
    const res = await app.request('/health', {}, placeholderEnv);
    expect(res.status).toBe(503);
    const rawText = await res.text();
    expect(rawText).toContain('MISCONFIGURED_ENVIRONMENT');
    expect(rawText).not.toContain('local-dev-only-processor-secret-change-me');
    expect(rawText).not.toContain('local-dev-only-doc-encryption-key-change-me');

    const weakKey = validateRuntimeEnv({ ...valid, DOCUMENT_ENCRYPTION_KEY: 'short' });
    expect(weakKey.ok).toBe(false);

    const wildcardCors = validateRuntimeEnv({ ...valid, CORS_ALLOWED_ORIGINS: '*' });
    expect(wildcardCors.ok).toBe(false);

    const missingDb = validateRuntimeEnv({ ...valid, DB: undefined });
    expect(missingDb.ok).toBe(false);

    const missingStorage = validateRuntimeEnv({
      ...valid,
      DOCUMENTS_KV: undefined,
      DOCUMENTS_BUCKET: undefined,
    });
    expect(missingStorage.ok).toBe(false);

    // Local dev KV still rejects missing encryption key
    const localMissingKey = validateRuntimeEnv({
      ENVIRONMENT: 'development',
      DOCUMENTS_KV: valid.DOCUMENTS_KV,
      DOCUMENT_ENCRYPTION_KEY: undefined,
    });
    expect(localMissingKey.ok).toBe(false);

    // Valid local dev passes
    expect(
      validateRuntimeEnv({
        ENVIRONMENT: 'development',
        DOCUMENTS_KV: valid.DOCUMENTS_KV,
        DOCUMENT_ENCRYPTION_KEY: 'local-dev-only-doc-encryption-key-change-me',
      }),
    ).toEqual({ ok: true });
  });

  it('exposes configured maxUploadSizeBytes on /health and enforces exact 5 MiB boundary', async () => {
    const env = makeValidStagingEnv();
    const app = createApp();

    const health = await app.request('/health', {}, env);
    expect(health.status).toBe(200);
    const hBody = (await health.json()) as {
      bindings: { storage: string };
      limits: { maxUploadSizeBytes: number };
    };
    expect(hBody.bindings.storage).toBe('kv');
    expect(hBody.limits.maxUploadSizeBytes).toBe(FIVE_MIB);

    // Exactly 5 MiB accepted for upload session creation
    const okSession = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'exact-5mib.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: FIVE_MIB,
        }),
      },
      env,
    );
    expect(okSession.status).toBe(201);

    // 5 MiB + 1 byte rejected with 413 FILE_TOO_LARGE
    const overSession = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'over-5mib.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: FIVE_MIB + 1,
        }),
      },
      env,
    );
    expect(overSession.status).toBe(413);
    expect(((await overSession.json()) as { error: { code: string } }).error.code).toBe(
      'FILE_TOO_LARGE',
    );
  });

  it('enforces maxBytes directly inside KvDocumentStorage adapter', async () => {
    const { kv } = createTestKv();
    const storage = new KvDocumentStorage(kv, VALID_STRONG_DOC_KEY, 3600);
    const oversized = new Uint8Array(FIVE_MIB + 1);
    await expect(
      storage.putObject('docs/too-big', oversized, {
        contentType: 'application/pdf',
        sha256Hex: '0'.repeat(64),
        shopId: 'shop_demo_local',
        documentId: 'doc_big',
        maxBytes: FIVE_MIB,
      }),
    ).rejects.toThrow(StorageError);
  });
});
