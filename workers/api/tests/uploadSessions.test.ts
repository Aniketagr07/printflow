import { describe, expect, it } from 'vitest';
import { PrintFlowRepository } from '../src/database/repository';
import { createApp } from '../src/index';
import type { Bindings } from '../src/types';
import { createTestD1, createTestR2, seedShop } from './helpers/localBindings';

const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.7\n%PrintFlow test payload\n%%EOF\n');
const SAMPLE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const SPOOFED_PDF = new TextEncoder().encode('MZ-not-a-pdf-executable-bytes-here!');

function setupTestEnv(overrides: Partial<Bindings> = {}) {
  const { db, rawDb } = createTestD1();
  const { bucket, store } = createTestR2();
  seedShop(rawDb, 'shop_demo_local', 'DEMO-SHOP', 'Demo Shop');
  seedShop(rawDb, 'shop_other_02', 'OTHER-02', 'Other Shop');

  const env: Bindings = {
    ENVIRONMENT: 'test',
    API_VERSION: 'v1',
    APP_NAME: 'PrintFlow API',
    CORS_ALLOWED_ORIGINS: 'http://localhost:5173',
    DB: db,
    DOCUMENTS_BUCKET: bucket,
    MAX_UPLOAD_SIZE_BYTES: '1048576',
    UPLOAD_SESSION_TTL_SECONDS: '900',
    DOCUMENT_RETENTION_HOURS: '24',
    RATE_LIMIT_MAX_REQUESTS: '50',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    ...overrides,
  };

  return { app: createApp(), env, db, rawDb, bucket, store };
}

describe('M2 D1 schema constraints & repository', () => {
  it('enforces foreign key and unique constraints on shops/upload_sessions', () => {
    const { rawDb } = createTestD1();
    const now = new Date().toISOString();

    expect(() =>
      rawDb
        .prepare(
          `INSERT INTO upload_sessions (
            id, shop_id, document_id, token_hash, status,
            expected_size_bytes, expected_mime_type, display_name, object_key,
            expires_at, created_at, updated_at
          ) VALUES ('u1', 'nonexistent_shop', 'd1', 'h1', 'CREATED', 100, 'application/pdf', 'a.pdf', 'k1', ?, ?, ?)`,
        )
        .run(now, now, now),
    ).toThrow();

    seedShop(rawDb, 's1', 'CODE-1');
    expect(() => seedShop(rawDb, 's2', 'CODE-1')).toThrow();
  });

  it('rejects invalid state transitions and expires abandoned sessions', async () => {
    const { db, rawDb, env } = setupTestEnv();
    const repo = new PrintFlowRepository(db);

    const createRes = await createApp().request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'notes.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SAMPLE_PDF.byteLength,
        }),
      },
      env,
    );
    const created = (await createRes.json()) as { sessionId: string };

    // CREATED -> READY is invalid
    const invalid = await repo.transitionStatus(
      created.sessionId,
      'CREATED',
      'READY',
      new Date().toISOString(),
    );
    expect(invalid).toBe(false);

    // Backdate expiry and run cleanup helper
    rawDb
      .prepare('UPDATE upload_sessions SET expires_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', created.sessionId);

    const expiredKeys = await repo.markExpiredSessions(new Date().toISOString());
    expect(expiredKeys).toHaveLength(1);
    const row = await repo.getUploadSession(created.sessionId);
    expect(row?.status).toBe('EXPIRED');
  });
});

describe('M2 Upload Sessions & Preflight API', () => {
  it('completes full private upload lifecycle: create -> upload -> complete -> preflight -> delete', async () => {
    const { app, env, rawDb, store } = setupTestEnv();

    // 1. Create upload session
    const createRes = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: '../../secret/notes.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SAMPLE_PDF.byteLength,
        }),
      },
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      sessionId: string;
      documentId: string;
      uploadToken: string;
      uploadPath: string;
    };
    expect(created.uploadToken).toMatch(/^pfup_/);

    // Raw token MUST NOT be stored in D1 or audit logs
    const storedRow = rawDb
      .prepare('SELECT token_hash, object_key, display_name FROM upload_sessions WHERE id = ?')
      .get(created.sessionId) as { token_hash: string; object_key: string; display_name: string };
    expect(storedRow.token_hash).not.toBe(created.uploadToken);
    expect(storedRow.object_key).not.toContain('notes.pdf');
    expect(storedRow.object_key).not.toContain('..');
    expect(storedRow.display_name).toBe('notes.pdf');

    // 2. Upload bytes (Worker-mediated private R2)
    const uploadRes = await app.request(
      created.uploadPath,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${created.uploadToken}`,
          'Content-Type': 'application/pdf',
          'X-Shop-Id': 'DEMO-SHOP',
        },
        body: SAMPLE_PDF,
      },
      env,
    );
    expect(uploadRes.status).toBe(200);
    expect(store.size).toBe(1);

    // Re-upload attempt blocked (cannot overwrite)
    const overwriteRes = await app.request(
      created.uploadPath,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${created.uploadToken}`,
          'Content-Type': 'application/pdf',
        },
        body: SAMPLE_PDF,
      },
      env,
    );
    expect(overwriteRes.status).toBe(409);

    // 3. Complete upload (idempotent)
    const complete1 = await app.request(
      `/api/v1/upload-sessions/${created.sessionId}/complete`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.uploadToken}` },
      },
      env,
    );
    expect(complete1.status).toBe(200);
    const body1 = (await complete1.json()) as { idempotentReplay: boolean };
    expect(body1.idempotentReplay).toBe(false);

    const complete2 = await app.request(
      `/api/v1/upload-sessions/${created.sessionId}/complete`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.uploadToken}` },
      },
      env,
    );
    expect(complete2.status).toBe(200);
    const body2 = (await complete2.json()) as { idempotentReplay: boolean };
    expect(body2.idempotentReplay).toBe(true);

    // 4. Preflight screening (must NOT claim readyToPrint or invent pageCount)
    const preflightRes = await app.request(
      `/api/v1/upload-sessions/${created.sessionId}/preflight`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.uploadToken}` },
      },
      env,
    );
    expect(preflightRes.status).toBe(200);
    const preflightBody = (await preflightRes.json()) as {
      session: { status: string };
      preflight: { passed: boolean; screeningOnly: boolean; readyToPrint: boolean; pageCount: number | null };
    };
    expect(preflightBody.session.status).toBe('READY');
    expect(preflightBody.preflight.passed).toBe(true);
    expect(preflightBody.preflight.screeningOnly).toBe(true);
    expect(preflightBody.preflight.readyToPrint).toBe(false);
    expect(preflightBody.preflight.pageCount).toBeNull();

    // 5. Delete removes R2 object and soft-deletes D1 rows
    const delRes = await app.request(
      `/api/v1/upload-sessions/${created.sessionId}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${created.uploadToken}` },
      },
      env,
    );
    expect(delRes.status).toBe(200);
    expect(store.size).toBe(0);

    // Audit log contains zero raw tokens
    const logs = rawDb.prepare('SELECT metadata_json FROM audit_logs').all() as Array<{
      metadata_json: string;
    }>;
    expect(logs.length).toBeGreaterThanOrEqual(4);
    for (const log of logs) {
      expect(log.metadata_json).not.toContain(created.uploadToken);
    }
  });

  it('rejects missing auth, wrong token, and cross-shop IDOR attempts', async () => {
    const { app, env } = setupTestEnv();
    const createRes = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'img.png',
          mimeType: 'image/png',
          expectedSizeBytes: SAMPLE_PNG.byteLength,
        }),
      },
      env,
    );
    const created = (await createRes.json()) as { sessionId: string; uploadToken: string };

    // Missing token -> 401
    const noAuth = await app.request(`/api/v1/upload-sessions/${created.sessionId}`, {}, env);
    expect(noAuth.status).toBe(401);

    // Wrong token -> 403
    const badAuth = await app.request(
      `/api/v1/upload-sessions/${created.sessionId}`,
      { headers: { Authorization: 'Bearer pfup_wrong_token' } },
      env,
    );
    expect(badAuth.status).toBe(403);

    // Cross-shop mismatch -> 403 SHOP_MISMATCH
    const idorRes = await app.request(
      `/api/v1/upload-sessions/${created.sessionId}`,
      {
        headers: {
          Authorization: `Bearer ${created.uploadToken}`,
          'X-Shop-Id': 'OTHER-02',
        },
      },
      env,
    );
    expect(idorRes.status).toBe(403);
    const idorBody = (await idorRes.json()) as { error: { code: string } };
    expect(idorBody.error.code).toBe('SHOP_MISMATCH');
  });

  it('rejects malformed JSON, unsupported MIME, oversized, spoofed signature, and wrong size', async () => {
    const { app, env } = setupTestEnv({ MAX_UPLOAD_SIZE_BYTES: '1024' });

    // Malformed JSON
    const badJson = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad json',
      },
      env,
    );
    expect(badJson.status).toBe(400);

    // Unsupported MIME type
    const badMime = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'shell.exe',
          mimeType: 'application/x-msdownload',
          expectedSizeBytes: 100,
        }),
      },
      env,
    );
    expect(badMime.status).toBe(400);

    // Oversized file
    const tooBig = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'big.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: 2048,
        }),
      },
      env,
    );
    expect(tooBig.status).toBe(413);

    // Unknown shop
    const badShop = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'NO-SUCH-SHOP',
          fileName: 'a.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SAMPLE_PDF.byteLength,
        }),
      },
      env,
    );
    expect(badShop.status).toBe(404);

    // Spoofed PDF signature -> 415
    const spoofCreate = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'fake.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SPOOFED_PDF.byteLength,
        }),
      },
      env,
    );
    const spoofed = (await spoofCreate.json()) as { uploadPath: string; uploadToken: string };
    const spoofUpload = await app.request(
      spoofed.uploadPath,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${spoofed.uploadToken}` },
        body: SPOOFED_PDF,
      },
      env,
    );
    expect(spoofUpload.status).toBe(415);

    // Empty body -> 400
    const emptyCreate = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'empty.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: 10,
        }),
      },
      env,
    );
    const empty = (await emptyCreate.json()) as { uploadPath: string; uploadToken: string };
    const emptyUpload = await app.request(
      empty.uploadPath,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${empty.uploadToken}` },
        body: new Uint8Array(0),
      },
      env,
    );
    expect(emptyUpload.status).toBe(400);
  });

  it('rejects expired session uploads and enforces rate limits', async () => {
    const { app, env, rawDb } = setupTestEnv({ RATE_LIMIT_MAX_REQUESTS: '2' });

    const r1 = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '10.0.0.1' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'ok.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SAMPLE_PDF.byteLength,
        }),
      },
      env,
    );
    expect(r1.status).toBe(201);
    const s1 = (await r1.json()) as { sessionId: string; uploadPath: string; uploadToken: string };

    // Expire session
    rawDb
      .prepare('UPDATE upload_sessions SET expires_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', s1.sessionId);

    const expiredRes = await app.request(
      s1.uploadPath,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${s1.uploadToken}`,
          'cf-connecting-ip': '10.0.0.1',
        },
        body: SAMPLE_PDF,
      },
      env,
    );
    expect(expiredRes.status).toBe(410);

    // 3rd request from same IP exceeds limit=2 -> 429
    const limited = await app.request(
      `/api/v1/upload-sessions/${s1.sessionId}`,
      {
        headers: {
          Authorization: `Bearer ${s1.uploadToken}`,
          'cf-connecting-ip': '10.0.0.1',
        },
      },
      env,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
  });

  it('preflight rejects when R2 object is missing', async () => {
    const { app, env, rawDb, store } = setupTestEnv();
    const createRes = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'ghost.pdf',
          mimeType: 'application/pdf',
          expectedSizeBytes: SAMPLE_PDF.byteLength,
        }),
      },
      env,
    );
    const created = (await createRes.json()) as {
      sessionId: string;
      uploadPath: string;
      uploadToken: string;
    };

    await app.request(
      created.uploadPath,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${created.uploadToken}` },
        body: SAMPLE_PDF,
      },
      env,
    );

    // Simulate vanished R2 object
    store.clear();

    const preflight = await app.request(
      `/api/v1/upload-sessions/${created.sessionId}/preflight`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.uploadToken}` },
      },
      env,
    );
    expect(preflight.status).toBe(422);
    const body = (await preflight.json()) as {
      session: { status: string; rejectionCode: string };
    };
    expect(body.session.status).toBe('REJECTED');
    expect(body.session.rejectionCode).toBe('OBJECT_MISSING');

    const docRow = rawDb
      .prepare('SELECT status FROM documents WHERE upload_session_id = ?')
      .get(created.sessionId) as { status: string };
    expect(docRow.status).toBe('REJECTED');
  });
});
