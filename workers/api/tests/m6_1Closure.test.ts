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

const ADMIN_KEY = 'test-m61-admin-key-12345';
const WEBHOOK_SECRET = 'test-m61-webhook-secret-12345';
const MASTER_KEY = 'test-m61-station-master-key-67890';
const ALLOWED_ORIGIN = 'http://localhost:5173';
const EVIL_ORIGIN = 'https://evil.example.com';
const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.7\n%PrintFlow M6.1 PDF\n%%EOF\n');

function setupEnv(overrides: Partial<Bindings> = {}) {
  const { db, rawDb } = createTestD1();
  const { bucket } = createTestR2();
  seedShop(rawDb, 'shop_demo_local', 'DEMO-SHOP', 'Demo Shop');
  seedShop(rawDb, 'shop_other_02', 'OTHER-02', 'Other Shop');
  seedDemoPricing(rawDb, 'shop_demo_local', 'prc_demo_v2_official_a4');

  const env: Bindings = {
    ENVIRONMENT: 'test',
    API_VERSION: 'v1',
    APP_NAME: 'PrintFlow API',
    CORS_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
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
    ...overrides,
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

async function createValidatedOrderFixture(
  app: ReturnType<typeof createApp>,
  env: Bindings,
  idempotencyKey = `m61-${crypto.randomUUID()}`,
) {
  const up = await app.request(
    '/api/v1/upload-sessions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shopId: 'DEMO-SHOP',
        fileName: 'm61.pdf',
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
  const put = await app.request(
    created.uploadPath,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
      body: SAMPLE_PDF,
    },
    env,
  );
  const sha256 = ((await put.json()) as { session: { sha256: string } }).session.sha256;
  await app.request(
    `/api/v1/documents/${created.documentId}/process`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ status: 'VALIDATED', documentSha256: sha256, pageCount: 4 }),
    },
    env,
  );
  const qRes = await app.request(
    '/api/v1/quotes',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.uploadToken}` },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', documentId: created.documentId, copies: 1, colorMode: 'bw' }),
    },
    env,
  );
  const { quote } = (await qRes.json()) as { quote: { quoteId: string } };
  const oRes = await app.request(
    '/api/v1/orders',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.uploadToken}` },
      body: JSON.stringify({ shopId: 'DEMO-SHOP', quoteId: quote.quoteId, idempotencyKey }),
    },
    env,
  );
  const setCookie = oRes.headers.get('set-cookie') ?? '';
  const body = (await oRes.json()) as {
    order: { orderId: string };
    orderAccessToken: string;
  };
  const cookiePair = setCookie.split(';')[0] ?? '';
  return {
    created,
    sha256,
    orderId: body.order.orderId,
    orderAccessToken: body.orderAccessToken,
    setCookie,
    cookiePair,
  };
}

describe('M6.1 Closure: Order Recovery Cookie, CSRF, Processing Lease & Concurrent Webhooks', () => {
  it('establishes narrowly scoped HttpOnly recovery cookie, supports reload/reopen, enforces CSRF, expiry, revocation & logout', async () => {
    const { app, env, rawDb } = setupEnv();
    const orderA = await createValidatedOrderFixture(app, env, 'm61-rec-order-a');
    const orderB = await createValidatedOrderFixture(app, env, 'm61-rec-order-b');

    // 1. Order creation establishes scoped HttpOnly SameSite=Lax cookie with Max-Age
    expect(orderA.setCookie).toContain('pf_order_access=');
    expect(orderA.setCookie).toContain(`Path=/api/v1/orders/${encodeURIComponent(orderA.orderId)}`);
    expect(orderA.setCookie).toContain('HttpOnly');
    expect(orderA.setCookie).toContain('SameSite=Lax');
    expect(orderA.setCookie).toMatch(/Max-Age=\d+/);

    // 2 & 3. Reload / reopen recovers order access using cookie ONLY (no bearer, no raw token echoed back)
    const recovered = await app.request(
      `/api/v1/orders/${orderA.orderId}`,
      { headers: { Cookie: orderA.cookiePair } },
      env,
    );
    expect(recovered.status).toBe(200);
    const recoveredBody = (await recovered.json()) as Record<string, unknown>;
    expect(recoveredBody.orderAccessToken).toBeUndefined();
    expect((recoveredBody.order as { orderId: string }).orderId).toBe(orderA.orderId);

    // 4. Wrong-order cookie is rejected
    const wrongOrder = await app.request(
      `/api/v1/orders/${orderB.orderId}`,
      { headers: { Cookie: orderA.cookiePair } },
      env,
    );
    expect(wrongOrder.status).toBe(403);

    // 5. Cross-shop access is rejected
    const crossShop = await app.request(
      `/api/v1/orders/${orderA.orderId}`,
      { headers: { Cookie: orderA.cookiePair, 'X-Shop-Id': 'OTHER-02' } },
      env,
    );
    expect(crossShop.status).toBe(403);

    // 8. Missing credentials return 401
    expect((await app.request(`/api/v1/orders/${orderA.orderId}`, {}, env)).status).toBe(401);

    // 9. CSRF protection: mutating cookie request with missing or evil Origin -> 403 CSRF_REJECTED
    const missingOrigin = await app.request(
      `/api/v1/orders/${orderA.orderId}/mock-payment`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orderA.cookiePair },
        body: JSON.stringify({ scenario: 'SUCCEEDED' }),
      },
      env,
    );
    expect(missingOrigin.status).toBe(403);
    expect(((await missingOrigin.json()) as { error: { code: string } }).error.code).toBe('CSRF_REJECTED');

    const evilOrigin = await app.request(
      `/api/v1/orders/${orderA.orderId}/mock-payment`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: orderA.cookiePair,
          Origin: EVIL_ORIGIN,
        },
        body: JSON.stringify({ scenario: 'SUCCEEDED' }),
      },
      env,
    );
    expect(evilOrigin.status).toBe(403);
    expect(((await evilOrigin.json()) as { error: { code: string } }).error.code).toBe('CSRF_REJECTED');

    // Allowed Origin succeeds with cookie auth
    const goodOrigin = await app.request(
      `/api/v1/orders/${orderA.orderId}/mock-payment`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: orderA.cookiePair,
          Origin: ALLOWED_ORIGIN,
        },
        body: JSON.stringify({ scenario: 'PENDING' }),
      },
      env,
    );
    expect(goodOrigin.status).toBe(201);

    // 7. Expired credential returns HTTP 410 with TOKEN_EXPIRED
    rawDb
      .prepare('UPDATE student_access_tokens SET expires_at = ? WHERE order_id = ?')
      .run('2020-01-01T00:00:00.000Z', orderB.orderId);
    const expiredRes = await app.request(
      `/api/v1/orders/${orderB.orderId}`,
      { headers: { Cookie: orderB.cookiePair } },
      env,
    );
    expect(expiredRes.status).toBe(410);
    expect(((await expiredRes.json()) as { error: { code: string } }).error.code).toBe('TOKEN_EXPIRED');

    // 6. Explicit logout revokes credential and clears cookie
    const logoutRes = await app.request(
      `/api/v1/orders/${orderA.orderId}/session/logout`,
      {
        method: 'POST',
        headers: { Cookie: orderA.cookiePair, Origin: ALLOWED_ORIGIN },
      },
      env,
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get('set-cookie')).toContain('Max-Age=0');

    const afterLogout = await app.request(
      `/api/v1/orders/${orderA.orderId}`,
      { headers: { Cookie: orderA.cookiePair } },
      env,
    );
    expect(afterLogout.status).toBe(403);
    expect(((await afterLogout.json()) as { error: { code: string } }).error.code).toBe('TOKEN_REVOKED');
  });

  it('reclaims expired processing leases safely and rejects stale worker result submission', async () => {
    const { app, env, rawDb } = setupEnv();

    const enroll = await app.request(
      '/api/v1/admin/stations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
        body: JSON.stringify({ shopId: 'DEMO-SHOP', name: 'Station-Lease' }),
      },
      env,
    );
    const { station, credentialSecret } = (await enroll.json()) as {
      station: { stationId: string; credentialId: string };
      credentialSecret: string;
    };

    // Upload + preflight auto-enqueues processing job
    const up = await app.request(
      '/api/v1/upload-sessions',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          fileName: 'lease.pdf',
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
    const put = await app.request(
      created.uploadPath,
      { method: 'PUT', headers: { Authorization: `Bearer ${created.uploadToken}` }, body: SAMPLE_PDF },
      env,
    );
    const sha256 = ((await put.json()) as { session: { sha256: string } }).session.sha256;
    await app.request(`/api/v1/upload-sessions/${created.sessionId}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
    }, env);
    await app.request(`/api/v1/upload-sessions/${created.sessionId}/preflight`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
    }, env);

    // First claim succeeds (attempt 1)
    const claim1 = await app.request('/api/v1/agent/documents/claim', {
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
    const c1 = (await claim1.json()) as {
      job: { processingJobId: string; attemptCount: number };
      leaseToken: string;
    };
    expect(c1.job.attemptCount).toBe(1);

    // Simulate agent crash & lease expiry
    rawDb
      .prepare('UPDATE document_processing_jobs SET lease_expires_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', c1.job.processingJobId);

    // Stale worker cannot submit with expired lease
    const stalePayload = JSON.stringify({
      processingJobId: c1.job.processingJobId,
      documentSha256: sha256,
      status: 'VALIDATED',
      processorName: 'local-pypdf-validator-v1',
      pageCount: 2,
    });
    const staleRes = await app.request(`/api/v1/agent/documents/${created.documentId}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': c1.leaseToken,
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/documents/${created.documentId}/result`,
          bodyText: stalePayload,
        })),
      },
      body: stalePayload,
    }, env);
    expect(staleRes.status).toBe(409);
    expect(((await staleRes.json()) as { error: { code: string } }).error.code).toBe('LEASE_EXPIRED');

    // Restarted agent claims again -> reclaimExpiredProcessingLeases() re-queues and leases attempt 2!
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
    const c2 = (await claim2.json()) as {
      job: { processingJobId: string; attemptCount: number };
      leaseToken: string;
    };
    expect(c2.job.processingJobId).toBe(c1.job.processingJobId);
    expect(c2.job.attemptCount).toBe(2);

    // Old lease token cannot complete the newly leased job
    const oldTokenRes = await app.request(`/api/v1/agent/documents/${created.documentId}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': c1.leaseToken,
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/documents/${created.documentId}/result`,
          bodyText: stalePayload,
        })),
      },
      body: stalePayload,
    }, env);
    expect(oldTokenRes.status).toBe(403);

    // New lease completes cleanly
    const okRes = await app.request(`/api/v1/agent/documents/${created.documentId}/result`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': c2.leaseToken,
        ...(await signAgent({
          stationId: station.stationId,
          credentialId: station.credentialId,
          secret: credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/documents/${created.documentId}/result`,
          bodyText: stalePayload,
        })),
      },
      body: stalePayload,
    }, env);
    expect(okRes.status).toBe(200);
  });

  it('handles concurrent Promise.all payment.succeeded webhooks safely with exactly 1 payment event and 1 print job', async () => {
    const { app, env, rawDb } = setupEnv();

    await app.request(
      '/api/v1/admin/stations',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
        body: JSON.stringify({ shopId: 'DEMO-SHOP', name: 'Station-Concurrent' }),
      },
      env,
    );

    const fixture = await createValidatedOrderFixture(app, env, 'm61-conc-order');
    const payInit = await app.request(`/api/v1/orders/${fixture.orderId}/mock-payment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fixture.orderAccessToken}`,
      },
      body: JSON.stringify({ scenario: 'SUCCEEDED' }),
    }, env);
    const { localWebhookEnvelope } = (await payInit.json()) as {
      localWebhookEnvelope: { path: string; signatureHeader: string; signature: string; rawBody: string };
    };

    const sendWebhook = () =>
      app.request(
        localWebhookEnvelope.path,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [localWebhookEnvelope.signatureHeader]: localWebhookEnvelope.signature,
          },
          body: localWebhookEnvelope.rawBody,
        },
        env,
      );

    const responses = await Promise.all([sendWebhook(), sendWebhook(), sendWebhook(), sendWebhook(), sendWebhook()]);
    const statuses = responses.map((r) => r.status);
    expect(statuses.every((s) => s === 200)).toBe(true);

    const bodies = (await Promise.all(responses.map((r) => r.json()))) as Array<{
      received: boolean;
      idempotentReplay: boolean;
    }>;
    expect(bodies.every((b) => b.received)).toBe(true);
    expect(bodies.filter((b) => !b.idempotentReplay).length).toBe(1);
    expect(bodies.filter((b) => b.idempotentReplay).length).toBe(4);

    const jobs = rawDb
      .prepare('SELECT COUNT(*) AS n FROM print_jobs WHERE order_id = ?')
      .get(fixture.orderId) as { n: number };
    expect(jobs.n).toBe(1);

    const events = rawDb
      .prepare("SELECT COUNT(*) AS n FROM payment_events WHERE order_id = ? AND event_type = 'payment.succeeded' AND outcome = 'PROCESSED'")
      .get(fixture.orderId) as { n: number };
    expect(events.n).toBe(1);
  });
});
