import { describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { sha256HexText } from '../src/security/crypto';
import type { Bindings } from '../src/types';
import {
  createTestD1,
  createTestKv,
  seedDemoPricing,
  seedShop,
} from './helpers/localBindings';

const ADMIN_KEY = 'test-m72-admin-key-12345';
const WEBHOOK_SECRET = 'test-m72-webhook-secret-12345';
const MASTER_KEY = 'test-m72-station-master-key-67890';
const DOC_KEY = 'test-m72-doc-encryption-key-abcdef-123456';
const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.7\n%PrintFlow M7.2 Collection PDF\n%%EOF\n');

function setupEnv() {
  const { db, rawDb } = createTestD1();
  const { kv } = createTestKv();
  seedShop(rawDb, 'shop_demo_local', 'DEMO-SHOP', 'Demo Shop');
  seedShop(rawDb, 'shop_other_02', 'OTHER-02', 'Other Shop');
  seedDemoPricing(rawDb, 'shop_demo_local', 'prc_demo_v2_official_a4');
  // Migration 0007 seeds compartments only when shop_demo_local existed during exec;
  // seed explicitly here for the in-memory test DB.
  const now = new Date().toISOString();
  const insertComp = rawDb.prepare(
    `INSERT OR IGNORE INTO locker_compartments (id, shop_id, locker_bank_id, display_label, status, door_state, last_activity_at)
     VALUES (?, 'shop_demo_local', 'locker_bank_demo_01', ?, 'AVAILABLE', 'DOOR_CLOSED', ?)`,
  );
  for (let i = 1; i <= 6; i++) {
    insertComp.run(`compartment_0${i}`, `Compartment ${i}`, now);
  }

  const env: Bindings = {
    ENVIRONMENT: 'test',
    API_VERSION: 'v1',
    APP_NAME: 'PrintFlow API',
    CORS_ALLOWED_ORIGINS: 'http://localhost:5173',
    DB: db,
    DOCUMENTS_KV: kv,
    DOCUMENT_ENCRYPTION_KEY: DOC_KEY,
    MAX_UPLOAD_SIZE_BYTES: String(5 * 1024 * 1024),
    UPLOAD_SESSION_TTL_SECONDS: '900',
    DOCUMENT_RETENTION_HOURS: '24',
    QUOTE_TTL_SECONDS: '600',
    RATE_LIMIT_MAX_REQUESTS: '400',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    INTERNAL_PROCESSOR_SECRET: ADMIN_KEY,
    MOCK_PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STATION_KEY_ENCRYPTION_SECRET: MASTER_KEY,
    LEASE_TTL_SECONDS: '120',
  };

  return { app: createApp(), env, rawDb };
}

async function createPaidOrderWithJob(
  app: ReturnType<typeof createApp>,
  env: Bindings,
  rawDb: ReturnType<typeof createTestD1>['rawDb'],
  options: { jobStatus?: string; spoolerJobId?: string | null; paid?: boolean; key?: string } = {},
) {
  const up = await app.request(
    '/api/v1/upload-sessions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shopId: 'DEMO-SHOP',
        fileName: 'col.pdf',
        mimeType: 'application/pdf',
        expectedSizeBytes: SAMPLE_PDF.byteLength,
      }),
    },
    env,
  );
  const created = (await up.json()) as {
    documentId: string;
    uploadPath: string;
    uploadToken: string;
  };
  const put = await app.request(created.uploadPath, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${created.uploadToken}` },
    body: SAMPLE_PDF,
  }, env);
  const sha = ((await put.json()) as { session: { sha256: string } }).session.sha256;
  await app.request(`/api/v1/documents/${created.documentId}/process`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
    body: JSON.stringify({ status: 'VALIDATED', documentSha256: sha, pageCount: 2 }),
  }, env);
  const qRes = await app.request('/api/v1/quotes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.uploadToken}` },
    body: JSON.stringify({ shopId: 'DEMO-SHOP', documentId: created.documentId, copies: 1, colorMode: 'bw' }),
  }, env);
  const { quote } = (await qRes.json()) as { quote: { quoteId: string } };
  const oRes = await app.request('/api/v1/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.uploadToken}` },
    body: JSON.stringify({
      shopId: 'DEMO-SHOP',
      quoteId: quote.quoteId,
      idempotencyKey: options.key ?? `m72-${crypto.randomUUID()}`,
    }),
  }, env);
  const { order, orderAccessToken } = (await oRes.json()) as {
    order: { orderId: string };
    orderAccessToken: string;
  };

  if (options.paid !== false) {
    const payInit = await app.request(`/api/v1/orders/${order.orderId}/mock-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${orderAccessToken}` },
      body: JSON.stringify({ scenario: 'SUCCEEDED' }),
    }, env);
    const { localWebhookEnvelope } = (await payInit.json()) as {
      localWebhookEnvelope: { path: string; signatureHeader: string; signature: string; rawBody: string };
    };
    await app.request(localWebhookEnvelope.path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [localWebhookEnvelope.signatureHeader]: localWebhookEnvelope.signature,
      },
      body: localWebhookEnvelope.rawBody,
    }, env);

    const jobStatus = options.jobStatus ?? 'COMPLETED';
    const spoolerId = options.spoolerJobId === undefined ? `sim_${crypto.randomUUID().slice(0, 8)}` : options.spoolerJobId;
    rawDb
      .prepare('UPDATE print_jobs SET status = ?, spooler_job_id = ? WHERE order_id = ?')
      .run(jobStatus, spoolerId, order.orderId);
  }

  return { orderId: order.orderId, orderAccessToken };
}

describe('M7.2 Smart Collection & QR Locker Simulation', () => {
  it('enforces eligibility: rejects unpaid, UNKNOWN, and non-simulated jobs', async () => {
    const { app, env, rawDb } = setupEnv();
    await app.request('/api/v1/admin/stations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', name: 'Stn-M72' }),
    }, env);

    const unpaid = await createPaidOrderWithJob(app, env, rawDb, { paid: false });
    expect(
      (await app.request(`/api/v1/orders/${unpaid.orderId}/collection`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${unpaid.orderAccessToken}` },
      }, env)).status,
    ).toBe(409);

    const unknownJob = await createPaidOrderWithJob(app, env, rawDb, { jobStatus: 'UNKNOWN' });
    expect(
      (await app.request(`/api/v1/orders/${unknownJob.orderId}/collection`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${unknownJob.orderAccessToken}` },
      }, env)).status,
    ).toBe(409);

    const nonSimJob = await createPaidOrderWithJob(app, env, rawDb, {
      jobStatus: 'COMPLETED',
      spoolerJobId: 'win32_999',
    });
    expect(
      (await app.request(`/api/v1/orders/${nonSimJob.orderId}/collection`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${nonSimJob.orderAccessToken}` },
      }, env)).status,
    ).toBe(422);
  });

  it('runs full secure lifecycle: hash-only token, concurrent scan guard, door close != collected, explicit confirm & release', async () => {
    const { app, env, rawDb } = setupEnv();
    await app.request('/api/v1/admin/stations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', name: 'Stn-M72-Full' }),
    }, env);

    const ord = await createPaidOrderWithJob(app, env, rawDb);

    // Requires order auth
    expect((await app.request(`/api/v1/orders/${ord.orderId}/collection`, { method: 'POST' }, env)).status).toBe(401);

    // Create collection session -> returns raw pfcol_ token ONCE
    const colRes = await app.request(`/api/v1/orders/${ord.orderId}/collection`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
    }, env);
    expect(colRes.status).toBe(201);
    const created = (await colRes.json()) as {
      collectionToken: string;
      collection: { compartmentId: string; completionMode: string; status: string };
    };
    expect(created.collectionToken.startsWith('pfcol_')).toBe(true);
    expect(created.collection.completionMode).toBe('SIMULATED');

    // Only SHA-256 hash stored in D1 (never raw token)
    const dbRow = rawDb
      .prepare('SELECT token_hash FROM collection_sessions WHERE order_id = ?')
      .get(ord.orderId) as { token_hash: string };
    expect(dbRow.token_hash).toBe(await sha256HexText(created.collectionToken));
    expect(dbRow.token_hash).not.toBe(created.collectionToken);

    // Replay creation does NOT re-disclose raw token
    const replay = await app.request(`/api/v1/orders/${ord.orderId}/collection`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
    }, env);
    expect(((await replay.json()) as { collectionToken?: string }).collectionToken).toBeUndefined();

    // Cross-shop & wrong-compartment unlock rejected
    expect(
      (await app.request('/api/v1/collection/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shopId: 'OTHER-02', collectionToken: created.collectionToken }),
      }, env)).status,
    ).toBe(403);
    expect(
      (await app.request('/api/v1/collection/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          collectionToken: created.collectionToken,
          compartmentId: 'compartment_06',
        }),
      }, env)).status,
    ).toBe(403);

    // Concurrent Promise.all unlock scans -> EXACTLY ONE succeeds, rest 409 TOKEN_ALREADY_USED
    const scan = () =>
      app.request('/api/v1/collection/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          collectionToken: created.collectionToken,
        }),
      }, env);
    const scans = await Promise.all([scan(), scan(), scan()]);
    const statuses = scans.map((s) => s.status).sort();
    expect(statuses).toEqual([200, 409, 409]);

    // Door OPEN and CLOSE do NOT auto-mark COLLECTED
    await app.request('/api/v1/collection/door-event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ compartmentId: created.collection.compartmentId, eventType: 'OPEN' }),
    }, env);
    await app.request('/api/v1/collection/door-event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ compartmentId: created.collection.compartmentId, eventType: 'CLOSE' }),
    }, env);
    const afterClose = await app.request(`/api/v1/orders/${ord.orderId}/collection`, {
      headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
    }, env);
    expect(((await afterClose.json()) as { collection: { status: string } }).collection.status).toBe(
      'DOOR_CLOSED',
    );

    // Explicit confirm marks COLLECTED & releases compartment back to AVAILABLE (idempotent)
    const conf = await app.request(`/api/v1/orders/${ord.orderId}/collection/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
    }, env);
    expect(conf.status).toBe(200);
    expect(((await conf.json()) as { collection: { status: string; compartmentStatus: string } }).collection).toMatchObject({
      status: 'COLLECTED',
      compartmentStatus: 'AVAILABLE',
    });

    const confAgain = await app.request(`/api/v1/orders/${ord.orderId}/collection/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
    }, env);
    expect(((await confAgain.json()) as { alreadyCollected: boolean }).alreadyCollected).toBe(true);
  });

  it('rejects expired and revoked collection tokens, protects operator endpoints, and handles full locker bank', async () => {
    const { app, env, rawDb } = setupEnv();
    await app.request('/api/v1/admin/stations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', name: 'Stn-M72-Edge' }),
    }, env);

    // Operator endpoints require auth
    expect((await app.request('/api/v1/admin/lockers', {}, env)).status).toBe(401);

    const ord1 = await createPaidOrderWithJob(app, env, rawDb);
    const r1 = await app.request(`/api/v1/orders/${ord1.orderId}/collection`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord1.orderAccessToken}` },
    }, env);
    const t1 = ((await r1.json()) as { collectionToken: string }).collectionToken;

    // Revoke token
    expect(
      (await app.request(`/api/v1/orders/${ord1.orderId}/collection/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ord1.orderAccessToken}` },
      }, env)).status,
    ).toBe(200);
    expect(
      (await app.request('/api/v1/collection/unlock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shopId: 'DEMO-SHOP', collectionToken: t1 }),
      }, env)).status,
    ).toBe(403);

    // Expired token -> 410 TOKEN_EXPIRED
    const ord2 = await createPaidOrderWithJob(app, env, rawDb);
    const r2 = await app.request(`/api/v1/orders/${ord2.orderId}/collection`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord2.orderAccessToken}` },
    }, env);
    const t2 = ((await r2.json()) as { collectionToken: string }).collectionToken;
    rawDb
      .prepare('UPDATE collection_sessions SET expires_at = ? WHERE order_id = ?')
      .run('2020-01-01T00:00:00.000Z', ord2.orderId);
    const expRes = await app.request('/api/v1/collection/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', collectionToken: t2 }),
    }, env);
    expect(expRes.status).toBe(410);

    // Exhaust remaining compartments -> 409 NO_COMPARTMENT_AVAILABLE
    rawDb.prepare("UPDATE locker_compartments SET status = 'OUT_OF_SERVICE' WHERE status = 'AVAILABLE'").run();
    const ord3 = await createPaidOrderWithJob(app, env, rawDb);
    const fullRes = await app.request(`/api/v1/orders/${ord3.orderId}/collection`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord3.orderAccessToken}` },
    }, env);
    expect(fullRes.status).toBe(409);
    expect(((await fullRes.json()) as { error: { code: string } }).error.code).toBe(
      'NO_COMPARTMENT_AVAILABLE',
    );
  });
});
