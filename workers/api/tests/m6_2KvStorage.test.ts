import { describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { buildCanonicalRequest, computeHmacSha256Hex } from '../src/security/agentAuth';
import { sha256HexBytes } from '../src/security/crypto';
import { StorageError } from '../src/storage/adapter';
import { KvDocumentStorage } from '../src/storage/kv';
import { StorageQuotaRepository } from '../src/storage/quota';
import type { Bindings } from '../src/types';
import {
  createTestD1,
  createTestKv,
  seedDemoPricing,
  seedShop,
} from './helpers/localBindings';

const ADMIN_KEY = 'test-m62-admin-key-12345';
const MASTER_KEY = 'test-m62-station-master-key-67890';
const DOC_KEY = 'test-m62-document-aes-gcm-key-abcdef-123456';
const WRONG_KEY = 'wrong-m62-document-aes-gcm-key-zyxwvu-654321';
const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.7\n%PrintFlow M6.2 Encrypted KV PDF\n%%EOF\n');

function setupKvEnv(overrides: Partial<Bindings> = {}) {
  const { db, rawDb } = createTestD1();
  const { kv, store } = createTestKv();
  seedShop(rawDb, 'shop_demo_local', 'DEMO-SHOP', 'Demo Shop');
  seedDemoPricing(rawDb, 'shop_demo_local', 'prc_demo_v2_official_a4');

  const env: Bindings = {
    ENVIRONMENT: 'test',
    API_VERSION: 'v1',
    APP_NAME: 'PrintFlow API',
    CORS_ALLOWED_ORIGINS: 'http://localhost:5173',
    DB: db,
    DOCUMENTS_KV: kv,
    DOCUMENT_ENCRYPTION_KEY: DOC_KEY,
    KV_STAGING_TTL_SECONDS: '3600',
    DAILY_KV_WRITE_LIMIT: '800',
    MAX_UPLOAD_SIZE_BYTES: String(10 * 1024 * 1024),
    UPLOAD_SESSION_TTL_SECONDS: '900',
    DOCUMENT_RETENTION_HOURS: '24',
    QUOTE_TTL_SECONDS: '600',
    RATE_LIMIT_MAX_REQUESTS: '100',
    AGENT_RATE_LIMIT_MAX_REQUESTS: '240',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    INTERNAL_PROCESSOR_SECRET: ADMIN_KEY,
    MOCK_PAYMENT_WEBHOOK_SECRET: 'test-m62-webhook-secret-12345',
    STATION_KEY_ENCRYPTION_SECRET: MASTER_KEY,
    LEASE_TTL_SECONDS: '120',
    ...overrides,
  };

  return { app: createApp(), env, db, rawDb, kv, store };
}

async function signAgent(params: {
  stationId: string;
  credentialId: string;
  secret: string;
  method: string;
  path: string;
  bodyText?: string;
}) {
  const rawBody = new TextEncoder().encode(params.bodyText ?? '');
  const bodySha256 = await sha256HexBytes(rawBody);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = `n_${crypto.randomUUID().replace(/-/g, '')}`;
  const canonical = buildCanonicalRequest({
    method: params.method,
    path: params.path,
    timestamp,
    nonce,
    bodySha256,
  });
  const signature = await computeHmacSha256Hex(canonical, params.secret);
  return {
    'X-Station-Id': params.stationId,
    'X-Credential-Id': params.credentialId,
    'X-Request-Timestamp': timestamp,
    'X-Request-Nonce': nonce,
    'X-Body-SHA256': bodySha256,
    'X-Station-Signature': signature,
  };
}

describe('M6.2 R2-Free Encrypted KV Storage & Quota Guard', () => {
  it('encrypts PDFs with AES-GCM-256 and unique nonces (never stores plaintext in KV)', async () => {
    const { kv, store } = createTestKv();
    const storage = new KvDocumentStorage(kv, DOC_KEY, 3600);
    const sha = await sha256HexBytes(SAMPLE_PDF);

    await storage.putObject('docs/key_a', SAMPLE_PDF, {
      contentType: 'application/pdf',
      sha256Hex: sha,
      shopId: 'shop_demo_local',
      documentId: 'doc_a',
    });
    await storage.putObject('docs/key_b', SAMPLE_PDF, {
      contentType: 'application/pdf',
      sha256Hex: sha,
      shopId: 'shop_demo_local',
      documentId: 'doc_b',
    });

    const rawA = store.get('docs/key_a')!.value;
    const rawB = store.get('docs/key_b')!.value;
    // Must start with magic "PFK1" and NOT contain plaintext PDF header
    expect(new TextDecoder().decode(rawA.subarray(0, 4))).toBe('PFK1');
    expect(new TextDecoder().decode(rawA)).not.toContain('%PDF-1.7');
    // Unique 96-bit nonces => distinct IV bytes
    expect(rawA.subarray(4, 16)).not.toEqual(rawB.subarray(4, 16));

    const roundTrip = await storage.getObjectBytes('docs/key_a');
    expect(roundTrip).toEqual(SAMPLE_PDF);
  });

  it('fails closed when encryption key is missing or weak', async () => {
    const { kv } = createTestKv();
    expect(() => new KvDocumentStorage(kv, undefined)).toThrow(StorageError);
    expect(() => new KvDocumentStorage(kv, 'too-short')).toThrow(StorageError);

    const { app, env } = setupKvEnv({ DOCUMENT_ENCRYPTION_KEY: undefined });
    const res = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'nokey.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SAMPLE_PDF.byteLength,
        }),
      },
      env,
    );
    expect(res.status).toBe(503);
    const errBody = (await res.json()) as { error: { code: string; message: string } };
    expect(['MISCONFIGURED_ENVIRONMENT', 'ENCRYPTION_CONFIG_MISSING']).toContain(errBody.error.code);
    expect(errBody.error.message).toContain('DOCUMENT_ENCRYPTION_KEY');
  });

  it('rejects wrong encryption key, corrupted ciphertext, and cross-key swap', async () => {
    const { kv, store } = createTestKv();
    const writer = new KvDocumentStorage(kv, DOC_KEY, 3600);
    const wrongReader = new KvDocumentStorage(kv, WRONG_KEY, 3600);
    const sha = await sha256HexBytes(SAMPLE_PDF);

    await writer.putObject('docs/k1', SAMPLE_PDF, {
      contentType: 'application/pdf',
      sha256Hex: sha,
      shopId: 'shop_demo_local',
      documentId: 'doc_1',
    });

    // Wrong key -> DECRYPTION_FAILED
    await expect(wrongReader.getObjectBytes('docs/k1')).rejects.toMatchObject({
      code: 'DECRYPTION_FAILED',
    });

    // Cross-key transplant fails AAD check -> DECRYPTION_FAILED
    const entry = store.get('docs/k1')!;
    store.set('docs/k2', { value: new Uint8Array(entry.value), metadata: entry.metadata });
    await expect(writer.getObjectBytes('docs/k2')).rejects.toMatchObject({
      code: 'DECRYPTION_FAILED',
    });

    // Corrupted ciphertext byte -> DECRYPTION_FAILED
    const corrupted = new Uint8Array(entry.value);
    corrupted[corrupted.byteLength - 1] = (corrupted[corrupted.byteLength - 1] ?? 0) ^ 0xff;
    store.set('docs/k3', { value: corrupted, metadata: entry.metadata });
    await expect(writer.getObjectBytes('docs/k3')).rejects.toMatchObject({
      code: 'DECRYPTION_FAILED',
    });

    // Truncated / bad magic -> CORRUPTED_CIPHERTEXT
    store.set('docs/k4', { value: new Uint8Array([1, 2, 3]), metadata: entry.metadata });
    await expect(writer.getObjectBytes('docs/k4')).rejects.toMatchObject({
      code: 'CORRUPTED_CIPHERTEXT',
    });
  });

  it('enforces atomic D1 daily KV write quota and handles two simultaneous uploads', async () => {
    const { app, env, db } = setupKvEnv({ DAILY_KV_WRITE_LIMIT: '2' });

    const makeSession = async (name: string) => {
      const r = await app.request(
        '/api/v1/upload-sessions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            shopId: 'DEMO-SHOP',
            fileName: name,
            mimeType: 'application/pdf',
            expectedSizeBytes: SAMPLE_PDF.byteLength,
          }),
        },
        env,
      );
      return (await r.json()) as {
        sessionId: string;
        uploadPath: string;
        uploadToken: string;
      };
    };

    const [s1, s2, s3] = await Promise.all([
      makeSession('u1.pdf'),
      makeSession('u2.pdf'),
      makeSession('u3.pdf'),
    ]);

    const [p1, p2] = await Promise.all([
      app.request(s1.uploadPath, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${s1.uploadToken}` },
        body: SAMPLE_PDF,
      }, env),
      app.request(s2.uploadPath, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${s2.uploadToken}` },
        body: SAMPLE_PDF,
      }, env),
    ]);
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);

    const quotaRepo = new StorageQuotaRepository(db);
    expect((await quotaRepo.getDailyUsage()).kvWrites).toBe(2);

    // 3rd upload exceeds atomic daily quota -> 429 STORAGE_QUOTA_EXHAUSTED
    const p3 = await app.request(s3.uploadPath, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${s3.uploadToken}` },
      body: SAMPLE_PDF,
    }, env);
    expect(p3.status).toBe(429);
    expect(((await p3.json()) as { error: { code: string } }).error.code).toBe(
      'STORAGE_QUOTA_EXHAUSTED',
    );
  });

  it('handles KV eventual-consistency transient miss cleanly on complete, preflight & agent download', async () => {
    const { app, env, store } = setupKvEnv();

    // Health reports kv storage backend
    const h = await app.request('/health', {}, env);
    const hBody = (await h.json()) as { bindings: { storage: string } };
    expect(hBody.bindings.storage).toBe('kv');

    const enroll = await app.request(
      '/api/v1/admin/stations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
        body: JSON.stringify({ shopId: 'DEMO-SHOP', name: 'Station-KV' }),
      },
      env,
    );
    const { station, credentialSecret } = (await enroll.json()) as {
      station: { stationId: string; credentialId: string };
      credentialSecret: string;
    };

    const up = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'ec.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SAMPLE_PDF.byteLength,
        }),
      },
      env,
    );
    const created = (await up.json()) as {
      sessionId: string;
      documentId: string;
      uploadPath: string;
      uploadToken: string;
    };
    await app.request(created.uploadPath, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
      body: SAMPLE_PDF,
    }, env);

    // Simulate KV propagation lag / expiry by clearing backing map
    store.clear();

    const comp = await app.request(`/api/v1/upload-sessions/${created.sessionId}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
    }, env);
    expect(comp.status).toBe(200);
    expect(((await comp.json()) as { storageConsistency: string }).storageConsistency).toBe(
      'PENDING_PROPAGATION',
    );

    const pref = await app.request(`/api/v1/upload-sessions/${created.sessionId}/preflight`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
    }, env);
    expect(pref.status).toBe(200);

    const claim = await app.request('/api/v1/agent/documents/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/documents/claim',
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    const claimed = (await claim.json()) as { leaseToken: string; downloadPath: string };

    const dl = await app.request(claimed.downloadPath, {
      method: 'GET',
      headers: {
        'X-Lease-Token': claimed.leaseToken,
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'GET',
          path: claimed.downloadPath,
        })),
      },
    }, env);
    expect(dl.status).toBe(409);
    expect(dl.headers.get('retry-after')).toBe('5');
    expect(((await dl.json()) as { error: { code: string } }).error.code).toBe(
      'STORAGE_TRANSIENT_MISS',
    );
  });

  it('rejects agent download on SHA-256 mismatch', async () => {
    const { app, env, rawDb } = setupKvEnv();
    const enroll = await app.request(
      '/api/v1/admin/stations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
        body: JSON.stringify({ shopId: 'DEMO-SHOP', name: 'Station-Sha' }),
      },
      env,
    );
    const { station, credentialSecret } = (await enroll.json()) as {
      station: { stationId: string; credentialId: string };
      credentialSecret: string;
    };

    const up = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'sha.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SAMPLE_PDF.byteLength,
        }),
      },
      env,
    );
    const created = (await up.json()) as {
      sessionId: string;
      documentId: string;
      uploadPath: string;
      uploadToken: string;
    };
    await app.request(created.uploadPath, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
      body: SAMPLE_PDF,
    }, env);
    await app.request(`/api/v1/upload-sessions/${created.sessionId}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
    }, env);
    await app.request(`/api/v1/upload-sessions/${created.sessionId}/preflight`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
    }, env);

    // Tamper expected hash in document_processing_jobs
    rawDb
      .prepare('UPDATE document_processing_jobs SET document_sha256 = ? WHERE document_id = ?')
      .run('f'.repeat(64), created.documentId);

    const claim = await app.request('/api/v1/agent/documents/claim', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/documents/claim',
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    const claimed = (await claim.json()) as { leaseToken: string; downloadPath: string };
    const dl = await app.request(claimed.downloadPath, {
      method: 'GET',
      headers: {
        'X-Lease-Token': claimed.leaseToken,
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'GET',
          path: claimed.downloadPath,
        })),
      },
    }, env);
    expect(dl.status).toBe(409);
    expect(((await dl.json()) as { error: { code: string } }).error.code).toBe(
      'DOCUMENT_HASH_MISMATCH',
    );
  });
});
