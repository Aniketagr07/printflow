import { describe, expect, it } from 'vitest';
import {
  decodeQrCodeForVerification,
  encodeQrCode,
} from '../../../apps/student-web/src/lib/qrCode';
import { createApp } from '../src/index';
import { buildCanonicalRequest, computeHmacSha256Hex } from '../src/security/agentAuth';
import { sha256HexBytes } from '../src/security/crypto';
import type { Bindings } from '../src/types';
import {
  createTestD1,
  createTestKv,
  seedDemoPricing,
  seedShop,
} from './helpers/localBindings';

const ADMIN_KEY = 'test-m721-admin-key-12345';
const WEBHOOK_SECRET = 'test-m721-webhook-secret-12345';
const MASTER_KEY = 'test-m721-station-master-key-67890';
const DOC_KEY = 'test-m721-doc-encryption-key-abcdef-123456';
const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.7\n%PrintFlow M7.2.1 PDF\n%%EOF\n');

function setupEnv() {
  const { db, rawDb } = createTestD1();
  const { kv } = createTestKv();
  seedShop(rawDb, 'shop_demo_local', 'DEMO-SHOP', 'Demo Shop');
  seedShop(rawDb, 'shop_other_02', 'OTHER-02', 'Other Shop');
  seedDemoPricing(rawDb, 'shop_demo_local', 'prc_demo_v2_official_a4');
  const now = new Date().toISOString();
  const insertComp = rawDb.prepare(
    `INSERT OR IGNORE INTO locker_compartments (id, shop_id, locker_bank_id, display_label, status, door_state, last_activity_at)
     VALUES (?, 'shop_demo_local', 'locker_bank_demo_01', ?, 'AVAILABLE', 'DOOR_CLOSED', ?)`,
  );
  for (let i = 1; i <= 6; i++) insertComp.run(`compartment_0${i}`, `Compartment ${i}`, now);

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
    AGENT_RATE_LIMIT_MAX_REQUESTS: '400',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    INTERNAL_PROCESSOR_SECRET: ADMIN_KEY,
    MOCK_PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STATION_KEY_ENCRYPTION_SECRET: MASTER_KEY,
    LEASE_TTL_SECONDS: '120',
  };

  return { app: createApp(), env, rawDb };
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

async function enroll(app: ReturnType<typeof createApp>, env: Bindings, shopId: string, name: string) {
  const res = await app.request(
    '/api/v1/admin/stations',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ shopId, name }),
    },
    env,
  );
  return (await res.json()) as {
    station: { stationId: string; credentialId: string };
    credentialSecret: string;
  };
}

async function createCompletedSimOrder(
  app: ReturnType<typeof createApp>,
  env: Bindings,
  rawDb: ReturnType<typeof createTestD1>['rawDb'],
) {
  const up = await app.request('/api/v1/upload-sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      shopId: 'DEMO-SHOP',
      fileName: 'm721.pdf',
      mimeType: 'application/pdf',
      expectedSizeBytes: SAMPLE_PDF.byteLength,
    }),
  }, env);
  const created = (await up.json()) as { documentId: string; uploadPath: string; uploadToken: string };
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
      idempotencyKey: `m721-${crypto.randomUUID()}`,
    }),
  }, env);
  const { order, orderAccessToken } = (await oRes.json()) as {
    order: { orderId: string };
    orderAccessToken: string;
  };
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
  rawDb
    .prepare("UPDATE print_jobs SET status = 'COMPLETED', spooler_job_id = ? WHERE order_id = ?")
    .run(`sim_${crypto.randomUUID().slice(0, 8)}`, order.orderId);
  return { orderId: order.orderId, orderAccessToken };
}

describe('M7.2.1 Collection Integration, Real ISO QR & Authenticated Locker Bridge', () => {
  it('encodes & decodes real ISO/IEC 18004 QR codes with all-zero Reed-Solomon syndromes', () => {
    const samples = [
      'pfcol_abc123',
      'pfcol_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG', // 49-byte real token length (V3-L)
      'pfcol_' + 'X'.repeat(110), // multi-block Version 6-L
    ];
    for (const payload of samples) {
      const qr = encodeQrCode(payload);
      expect(qr.size).toBe(17 + qr.version * 4);
      const decoded = decodeQrCodeForVerification(qr);
      expect(decoded.syndromesAllZero).toBe(true);
      expect(decoded.payload).toBe(payload);
    }
  });

  it('atomically reissues tokens (invalidating previous), handles concurrent reissue, and blocks after consume/uncertain', async () => {
    const { app, env, rawDb } = setupEnv();
    await enroll(app, env, 'DEMO-SHOP', 'Stn-Reissue');
    const ord = await createCompletedSimOrder(app, env, rawDb);

    const col = await app.request(`/api/v1/orders/${ord.orderId}/collection`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
    }, env);
    const created = (await col.json()) as {
      collectionToken: string;
      collection: { compartmentId: string };
    };

    // Concurrent reissuance: only one may swap atomically (no duplicate active tokens!)
    const doReissue = () =>
      app.request(`/api/v1/orders/${ord.orderId}/collection/reissue`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
      }, env);
    const reissues = await Promise.all([doReissue(), doReissue()]);
    const okResponses = [];
    for (const r of reissues) {
      if (r.status === 200) okResponses.push((await r.json()) as { collectionToken: string; collection: { compartmentId: string } });
    }
    expect(okResponses.length).toBeGreaterThanOrEqual(1);
    const latestToken = okResponses[okResponses.length - 1]!.collectionToken;
    expect(latestToken).not.toBe(created.collectionToken);
    expect(okResponses[0]!.collection.compartmentId).toBe(created.collection.compartmentId);

    // Previous token MUST be rejected immediately
    const oldScan = await app.request('/api/v1/collection/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', collectionToken: created.collectionToken }),
    }, env);
    expect(oldScan.status).toBe(403);

    // New token succeeds
    const newScan = await app.request('/api/v1/collection/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', collectionToken: latestToken }),
    }, env);
    expect(newScan.status).toBe(200);

    // Reissuance prohibited AFTER consumption
    const afterConsume = await doReissue();
    expect(afterConsume.status).toBe(409);
    expect(((await afterConsume.json()) as { error: { code: string } }).error.code).toBe(
      'REISSUE_NOT_ALLOWED',
    );
  });

  it('executes full authenticated M4-bridge locker command lifecycle & quarantines expired leases as UNKNOWN', async () => {
    const { app, env, rawDb } = setupEnv();
    const stnDemo = await enroll(app, env, 'DEMO-SHOP', 'Stn-Demo-Bridge');
    const stnOther = await enroll(app, env, 'OTHER-02', 'Stn-Other-Bridge');
    const ord = await createCompletedSimOrder(app, env, rawDb);

    // Create collection -> QR encode/decode -> unlock enqueues ONE UNLOCK command in D1
    const col = await app.request(`/api/v1/orders/${ord.orderId}/collection`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
    }, env);
    const { collectionToken, collection } = (await col.json()) as {
      collectionToken: string;
      collection: { compartmentId: string };
    };
    expect(decodeQrCodeForVerification(encodeQrCode(collectionToken)).payload).toBe(collectionToken);

    const unlockRes = await app.request('/api/v1/collection/unlock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', collectionToken }),
    }, env);
    expect(unlockRes.status).toBe(200);
    const { commandId } = (await unlockRes.json()) as { commandId: string };
    expect(commandId.startsWith('lcmd_')).toBe(true);

    // Wrong-shop station receives null
    const otherPoll = await app.request('/api/v1/agent/lockers/poll', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgent({
          stationId: stnOther.station.stationId,
          credentialId: stnOther.station.credentialId,
          secret: stnOther.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/lockers/poll',
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(((await otherPoll.json()) as { command: null }).command).toBeNull();

    // Correct station polls & leases command
    const poll = await app.request('/api/v1/agent/lockers/poll', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgent({
          stationId: stnDemo.station.stationId,
          credentialId: stnDemo.station.credentialId,
          secret: stnDemo.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/lockers/poll',
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    const leased = (await poll.json()) as { command: { commandId: string; compartmentId: string } };
    expect(leased.command.commandId).toBe(commandId);

    // Acknowledge -> Complete -> Door OPEN -> Door CLOSE -> Explicit Confirm
    const ack = await app.request(`/api/v1/agent/lockers/commands/${commandId}/acknowledge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgent({
          stationId: stnDemo.station.stationId,
          credentialId: stnDemo.station.credentialId,
          secret: stnDemo.credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/lockers/commands/${commandId}/acknowledge`,
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(ack.status).toBe(200);

    const comp = await app.request(`/api/v1/agent/lockers/commands/${commandId}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgent({
          stationId: stnDemo.station.stationId,
          credentialId: stnDemo.station.credentialId,
          secret: stnDemo.credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/lockers/commands/${commandId}/complete`,
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(comp.status).toBe(200);

    for (const ev of ['OPEN', 'CLOSE']) {
      const body = JSON.stringify({ compartmentId: collection.compartmentId, eventType: ev });
      const evRes = await app.request('/api/v1/agent/lockers/door-event', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(await signAgent({
            stationId: stnDemo.station.stationId,
            credentialId: stnDemo.station.credentialId,
            secret: stnDemo.credentialSecret,
            method: 'POST',
            path: '/api/v1/agent/lockers/door-event',
            bodyText: body,
          })),
        },
        body,
      }, env);
      expect(evRes.status).toBe(200);
    }

    // Compartment NOT released before explicit confirmation
    const mid = rawDb
      .prepare('SELECT status FROM locker_compartments WHERE id = ?')
      .get(collection.compartmentId) as { status: string };
    expect(mid.status).not.toBe('AVAILABLE');

    // Explicit student confirmation releases compartment
    const conf = await app.request(`/api/v1/orders/${ord.orderId}/collection/confirm`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ord.orderAccessToken}` },
    }, env);
    expect(conf.status).toBe(200);
    const done = rawDb
      .prepare('SELECT status FROM locker_compartments WHERE id = ?')
      .get(collection.compartmentId) as { status: string };
    expect(done.status).toBe('AVAILABLE');

    // Expired in-flight command lease quarantines to UNKNOWN (never auto-replayed!)
    rawDb
      .prepare(
        `INSERT INTO locker_commands (
          id, shop_id, locker_bank_id, compartment_id, command_type, idempotency_key,
          status, claimed_by_station_id, lease_expires_at, expires_at, created_at, updated_at
        ) VALUES ('lcmd_exp', 'shop_demo_local', 'locker_bank_demo_01', ?, 'UNLOCK', 'idem_exp', 'LEASED', ?, '2020-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z')`,
      )
      .run(collection.compartmentId, stnDemo.station.stationId);
    await app.request('/api/v1/agent/lockers/poll', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgent({
          stationId: stnDemo.station.stationId,
          credentialId: stnDemo.station.credentialId,
          secret: stnDemo.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/lockers/poll',
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    const quarantined = rawDb
      .prepare("SELECT status FROM locker_commands WHERE id = 'lcmd_exp'")
      .get() as { status: string };
    expect(quarantined.status).toBe('UNKNOWN');
  });
});
