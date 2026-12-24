import { describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import {
  buildCanonicalRequest,
  computeHmacSha256Hex,
} from '../src/security/agentAuth';
import { sha256HexBytes } from '../src/security/crypto';
import type { Bindings } from '../src/types';
import {
  createTestD1,
  createTestR2,
  seedDemoPricing,
  seedShop,
} from './helpers/localBindings';

const ADMIN_KEY = 'test-m6-admin-key-12345';
const WEBHOOK_SECRET = 'test-m6-webhook-secret-12345';
const MASTER_KEY = 'test-m6-station-master-key-67890';
const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.7\n%PrintFlow M6 E2E PDF\n%%EOF\n');

function setupEnv() {
  const { db, rawDb } = createTestD1();
  const { bucket } = createTestR2();
  seedShop(rawDb, 'shop_demo_local', 'DEMO-SHOP', 'Demo Shop');
  seedShop(rawDb, 'shop_other_02', 'OTHER-02', 'Other Shop');
  seedDemoPricing(rawDb, 'shop_demo_local', 'prc_demo_v2_official_a4');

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

describe('M6 Full Zero-Manual-Intervention E2E & Student Order Security', () => {
  it('runs complete autonomous workflow without manual /process or /dispatch calls', async () => {
    const { app, env, rawDb } = setupEnv();

    // Enroll shop's active station
    const enrollRes = await app.request(
      '/api/v1/admin/stations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
        body: JSON.stringify({ shopId: 'DEMO-SHOP', name: 'Station-M6' }),
      },
      env,
    );
    const { station, credentialSecret } = (await enrollRes.json()) as {
      station: { stationId: string; credentialId: string };
      credentialSecret: string;
    };

    // 1. Student uploads & screens PDF (auto-enqueues document_processing_jobs!)
    const up = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'm6-auto.pdf',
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
    const putRes = await app.request(created.uploadPath, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
      body: SAMPLE_PDF,
    }, env);
    const sha256 = ((await putRes.json()) as { session: { sha256: string } }).session.sha256;
    await app.request(`/api/v1/upload-sessions/${created.sessionId}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
    }, env);
    await app.request(`/api/v1/upload-sessions/${created.sessionId}/preflight`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
    }, env);

    // 2. Agent automatically claims document processing job (HMAC-authenticated)
    const claimRes = await app.request('/api/v1/agent/documents/claim', {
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
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as {
      job: { processingJobId: string; documentId: string; documentSha256: string };
      leaseToken: string;
      downloadPath: string;
    };
    expect(claimed.job.documentId).toBe(created.documentId);

    // Duplicate claim returns null (atomic lease prevents double-claim)
    const claim2 = await app.request('/api/v1/agent/documents/claim', {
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
    expect(((await claim2.json()) as { job: null }).job).toBeNull();

    // Agent downloads PDF securely using processing lease
    const dlRes = await app.request(claimed.downloadPath, {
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
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('x-document-sha256')).toBe(sha256);

    // Agent posts authoritative result (simulating LocalPdfDocumentProcessor)
    const resultPayload = JSON.stringify({
      processingJobId: claimed.job.processingJobId,
      documentSha256: sha256,
      status: 'VALIDATED',
      processorName: 'local-pypdf-validator-v1',
      pageCount: 10,
      pageDimensions: [{ page: 1, width_pt: 595, height_pt: 842 }],
      isEncrypted: false,
    });
    const procResult = await app.request(`/api/v1/agent/documents/${created.documentId}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': claimed.leaseToken,
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/documents/${created.documentId}/result`,
          bodyText: resultPayload,
        })),
      },
      body: resultPayload,
    }, env);
    expect(procResult.status).toBe(200);

    // Replaying result rejected (409)
    const replayResult = await app.request(`/api/v1/agent/documents/${created.documentId}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': claimed.leaseToken,
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/documents/${created.documentId}/result`,
          bodyText: resultPayload,
        })),
      },
      body: resultPayload,
    }, env);
    expect(replayResult.status).toBe(409);

    // 3. Student creates quote & order with uploadToken
    const qRes = await app.request('/api/v1/quotes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.uploadToken}` },
      body: JSON.stringify({
        shopId: 'DEMO-SHOP',
        documentId: created.documentId,
        copies: 2,
        colorMode: 'color',
        paperSize: 'A4',
        duplex: true,
      }),
    }, env);
    expect(qRes.status).toBe(201);
    const { quote } = (await qRes.json()) as { quote: { quoteId: string; totalAmountPaise: number } };
    expect(quote.totalAmountPaise).toBe(14000); // Official A4 colour duplex 1-10: 10*7*2=₹140

    const oRes = await app.request('/api/v1/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.uploadToken}` },
      body: JSON.stringify({
        shopId: 'DEMO-SHOP',
        quoteId: quote.quoteId,
        idempotencyKey: 'm6-auto-order-001',
      }),
    }, env);
    expect(oRes.status).toBe(201);
    const { order, orderAccessToken } = (await oRes.json()) as {
      order: { orderId: string };
      orderAccessToken: string;
    };

    // 4. Security checks: ID-only, wrong token, revoked/expired, cross-shop ALL rejected!
    expect((await app.request(`/api/v1/orders/${order.orderId}`, {}, env)).status).toBe(401);
    expect(
      (await app.request(`/api/v1/orders/${order.orderId}`, {
        headers: { Authorization: 'Bearer pford_wrong' },
      }, env)).status,
    ).toBe(403);
    expect(
      (await app.request(`/api/v1/orders/${order.orderId}`, {
        headers: { Authorization: `Bearer ${orderAccessToken}`, 'X-Shop-Id': 'OTHER-02' },
      }, env)).status,
    ).toBe(403);
    expect(
      (await app.request(`/api/v1/orders/${order.orderId}/mock-payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario: 'SUCCEEDED' }),
      }, env)).status,
    ).toBe(401);

    // 5. Verified payment webhook AUTOMATICALLY creates one print job!
    const payInit = await app.request(`/api/v1/orders/${order.orderId}/mock-payment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${orderAccessToken}` },
      body: JSON.stringify({ scenario: 'SUCCEEDED' }),
    }, env);
    const { localWebhookEnvelope } = (await payInit.json()) as {
      localWebhookEnvelope: { path: string; signatureHeader: string; signature: string; rawBody: string };
    };
    const wh = await app.request(localWebhookEnvelope.path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [localWebhookEnvelope.signatureHeader]: localWebhookEnvelope.signature,
      },
      body: localWebhookEnvelope.rawBody,
    }, env);
    expect(wh.status).toBe(200);
    const whBody = (await wh.json()) as {
      printDispatched: boolean;
      dispatchStatus: string;
      printJobId: string;
    };
    expect(whBody.printDispatched).toBe(true);
    expect(whBody.dispatchStatus).toBe('DISPATCHED');

    // Duplicate webhook does NOT create another print job
    await app.request(localWebhookEnvelope.path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [localWebhookEnvelope.signatureHeader]: localWebhookEnvelope.signature,
      },
      body: localWebhookEnvelope.rawBody,
    }, env);
    const jobCount = rawDb.prepare('SELECT COUNT(*) AS n FROM print_jobs').get() as { n: number };
    expect(jobCount.n).toBe(1);

    // 6. Student order tracking returns safe printJob projection!
    const trackRes = await app.request(`/api/v1/orders/${order.orderId}`, {
      headers: { Authorization: `Bearer ${orderAccessToken}` },
    }, env);
    expect(trackRes.status).toBe(200);
    const tracked = (await trackRes.json()) as {
      order: { status: string; printDispatched: boolean; printJob: { status: string; jobId: string } };
    };
    expect(tracked.order.status).toBe('PAID');
    expect(tracked.order.printDispatched).toBe(true);
    expect(tracked.order.printJob.status).toBe('QUEUED');
    expect(tracked.order.printJob.jobId).toBe(whBody.printJobId);

    // Expired/revoked student order token rejected
    rawDb
      .prepare('UPDATE student_access_tokens SET revoked_at = ? WHERE order_id = ?')
      .run(new Date().toISOString(), order.orderId);
    expect(
      (await app.request(`/api/v1/orders/${order.orderId}`, {
        headers: { Authorization: `Bearer ${orderAccessToken}` },
      }, env)).status,
    ).toBe(403);
  });

  it('preserves PAID state safely when no active station exists (PENDING_NO_STATION)', async () => {
    const { app, env, rawDb } = setupEnv();
    // Upload + direct processor setup (no station enrolled!)
    const up = await app.request('/api/v1/upload-sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shopId: 'DEMO-SHOP',
        fileName: 'nostn.pdf',
        mimeType: 'application/pdf',
        expectedSizeBytes: SAMPLE_PDF.byteLength,
      }),
    }, env);
    const created = (await up.json()) as {
      sessionId: string;
      documentId: string;
      uploadPath: string;
      uploadToken: string;
    };
    const put = await app.request(created.uploadPath, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
      body: SAMPLE_PDF,
    }, env);
    const sha256 = ((await put.json()) as { session: { sha256: string } }).session.sha256;
    await app.request(`/api/v1/documents/${created.documentId}/process`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ status: 'VALIDATED', documentSha256: sha256, pageCount: 2 }),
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
      body: JSON.stringify({ shopId: 'DEMO-SHOP', quoteId: quote.quoteId, idempotencyKey: 'no-stn-001' }),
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
    const wh = await app.request(localWebhookEnvelope.path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [localWebhookEnvelope.signatureHeader]: localWebhookEnvelope.signature,
      },
      body: localWebhookEnvelope.rawBody,
    }, env);
    const body = (await wh.json()) as { printDispatched: boolean; dispatchStatus: string; order: { status: string } };
    expect(body.order.status).toBe('PAID');
    expect(body.printDispatched).toBe(false);
    expect(body.dispatchStatus).toBe('PENDING_NO_STATION');

    const audit = rawDb
      .prepare("SELECT event_type FROM audit_logs WHERE event_type = 'order.dispatch_pending_no_station'")
      .get() as { event_type: string } | undefined;
    expect(audit?.event_type).toBe('order.dispatch_pending_no_station');
  });
});
