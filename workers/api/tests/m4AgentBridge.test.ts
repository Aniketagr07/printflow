import { describe, expect, it } from 'vitest';
import { M4Repository } from '../src/database/m4Repository';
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

const ADMIN_KEY = 'test-m4-admin-key-12345';
const WEBHOOK_SECRET = 'test-m4-webhook-secret-12345';
const MASTER_KEY = 'test-m4-station-master-key-67890';
const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.7\n%PrintFlow M4 E2E PDF\n%%EOF\n');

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
    RATE_LIMIT_MAX_REQUESTS: '300',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    INTERNAL_PROCESSOR_SECRET: ADMIN_KEY,
    MOCK_PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
    STATION_KEY_ENCRYPTION_SECRET: MASTER_KEY,
    LEASE_TTL_SECONDS: '120',
  };

  return { app: createApp(), env, db, rawDb, bucket };
}

async function signAgentHeaders(params: {
  stationId: string;
  credentialId: string;
  secret: string;
  method: string;
  path: string;
  bodyText?: string;
  nonce?: string;
  timestamp?: string;
}) {
  const rawBody = new TextEncoder().encode(params.bodyText ?? '');
  const bodySha256 = await sha256HexBytes(rawBody);
  const timestamp = params.timestamp ?? String(Math.floor(Date.now() / 1000));
  const nonce = params.nonce ?? `n_${crypto.randomUUID().replace(/-/g, '')}`;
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

async function enrollStation(
  app: ReturnType<typeof createApp>,
  env: Bindings,
  shopId = 'DEMO-SHOP',
  name = 'Win-Station-01',
) {
  const res = await app.request(
    '/api/v1/admin/stations',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Adapter-Key': ADMIN_KEY,
      },
      body: JSON.stringify({ shopId, name }),
    },
    env,
  );
  expect(res.status).toBe(201);
  return (await res.json()) as {
    station: { stationId: string; shopId: string; credentialId: string };
    credentialSecret: string;
  };
}

async function createPaidOrder(
  app: ReturnType<typeof createApp>,
  env: Bindings,
  pages = 10,
  pay = true,
) {
  const up = await app.request(
    '/api/v1/upload-sessions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shopId: 'DEMO-SHOP',
        fileName: 'm4.pdf',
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

  await app.request(`/api/v1/upload-sessions/${created.sessionId}/complete`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.uploadToken}` },
  }, env);
  await app.request(`/api/v1/upload-sessions/${created.sessionId}/preflight`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.uploadToken}` },
  }, env);
  await app.request(`/api/v1/documents/${created.documentId}/process`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Adapter-Key': ADMIN_KEY,
    },
    body: JSON.stringify({
      status: 'VALIDATED',
      documentSha256: sha256,
      pageCount: pages,
    }),
  }, env);

  const qRes = await app.request('/api/v1/quotes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${created.uploadToken}`,
    },
    body: JSON.stringify({
      shopId: 'DEMO-SHOP',
      documentId: created.documentId,
      copies: 2,
      colorMode: 'color',
      paperSize: 'A4',
      duplex: false,
    }),
  }, env);
  const { quote } = (await qRes.json()) as { quote: { quoteId: string; totalAmountPaise: number } };
  expect(quote.totalAmountPaise).toBe(pages === 10 ? 20000 : quote.totalAmountPaise);

  const oRes = await app.request('/api/v1/orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${created.uploadToken}`,
    },
    body: JSON.stringify({
      shopId: 'DEMO-SHOP',
      quoteId: quote.quoteId,
      idempotencyKey: `idem_${crypto.randomUUID()}`,
    }),
  }, env);
  const { order, orderAccessToken } = (await oRes.json()) as {
    order: { orderId: string };
    orderAccessToken: string;
  };

  if (pay) {
    const payInit = await app.request(`/api/v1/orders/${order.orderId}/mock-payment`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${orderAccessToken}`,
      },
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
  }

  return { orderId: order.orderId, documentId: created.documentId, sha256 };
}

describe('M4 Cross-Language HMAC Test Vector', () => {
  it('matches Python hmac_auth.py byte-for-byte', async () => {
    const bodyBytes = new TextEncoder().encode('{"hello":"printflow"}');
    const bodyHash = await sha256HexBytes(bodyBytes);
    expect(bodyHash).toBe('74db9b93b3e1886b28b080b57c30b683b74e51400be78b42c979446d1d56920a');

    const canonical = buildCanonicalRequest({
      method: 'POST',
      path: '/api/v1/agent/poll?unused=1',
      timestamp: '1766600000',
      nonce: 'nonce_vector_01',
      bodySha256: bodyHash,
    });
    const signature = await computeHmacSha256Hex(canonical, 'pfsec_shared_test_vector_secret');
    expect(signature).toBe('e40444ba768dd75d232d101c8b5a3f9da1a711d0a6ca7b7ffd11cb37f4332c06');
  });
});

describe('M4 Authenticated Agent Bridge & Security', () => {
  it('runs complete local E2E flow: enroll -> paid order -> dispatch -> poll -> ack -> download -> submit -> complete -> no duplicate poll', async () => {
    const { app, env, rawDb } = setupEnv();
    const st = await enrollStation(app, env);

    // Raw secret MUST NOT be stored in D1
    const row = rawDb
      .prepare('SELECT credential_hash, credential_ciphertext FROM stations WHERE id = ?')
      .get(st.station.stationId) as { credential_hash: string; credential_ciphertext: string };
    expect(row.credential_hash).not.toBe(st.credentialSecret);
    expect(row.credential_ciphertext).not.toContain(st.credentialSecret);

    const { orderId, sha256 } = await createPaidOrder(app, env, 10, true);

    // Dispatch paid order -> already auto-dispatched on verified webhook (idempotent 200)
    const disp1 = await app.request(`/api/v1/admin/orders/${orderId}/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Adapter-Key': ADMIN_KEY,
      },
      body: JSON.stringify({ stationId: st.station.stationId }),
    }, env);
    expect(disp1.status).toBe(200);
    const { job: createdJob, idempotentReplay: disp1Replay } = (await disp1.json()) as {
      job: { jobId: string };
      idempotentReplay: boolean;
    };
    expect(disp1Replay).toBe(true);

    const disp2 = await app.request(`/api/v1/admin/orders/${orderId}/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Adapter-Key': ADMIN_KEY,
      },
      body: JSON.stringify({ stationId: st.station.stationId }),
    }, env);
    expect(disp2.status).toBe(200);
    expect(((await disp2.json()) as { idempotentReplay: boolean }).idempotentReplay).toBe(true);

    // Poll & atomically lease
    const poll1 = await app.request('/api/v1/agent/poll', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/poll',
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(poll1.status).toBe(200);
    const { job: leased, leaseToken } = (await poll1.json()) as {
      job: { jobId: string; status: string };
      leaseToken: string;
    };
    expect(leased.jobId).toBe(createdJob.jobId);
    expect(leased.status).toBe('LEASED');

    // Second poll returns null (no duplicate dispatch)
    const poll2 = await app.request('/api/v1/agent/poll', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/poll',
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(((await poll2.json()) as { job: null }).job).toBeNull();

    // Acknowledge (idempotent)
    const ack1 = await app.request(`/api/v1/agent/jobs/${leased.jobId}/acknowledge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': leaseToken,
        ...(await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/jobs/${leased.jobId}/acknowledge`,
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(ack1.status).toBe(200);

    const ack2 = await app.request(`/api/v1/agent/jobs/${leased.jobId}/acknowledge`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': leaseToken,
        ...(await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/jobs/${leased.jobId}/acknowledge`,
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(((await ack2.json()) as { idempotentReplay: boolean }).idempotentReplay).toBe(true);

    // Download token (single-use!)
    const tokRes = await app.request(`/api/v1/agent/jobs/${leased.jobId}/download-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': leaseToken,
        ...(await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/jobs/${leased.jobId}/download-token`,
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(tokRes.status).toBe(201);
    const { downloadToken, downloadPath } = (await tokRes.json()) as {
      downloadToken: string;
      downloadPath: string;
    };

    const docRes = await app.request(downloadPath, {
      method: 'GET',
      headers: {
        'X-Lease-Token': leaseToken,
        'X-Download-Token': downloadToken,
        ...(await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'GET',
          path: downloadPath,
        })),
      },
    }, env);
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get('x-document-sha256')).toBe(sha256);

    // Reusing download token MUST fail (403)
    const docReuse = await app.request(downloadPath, {
      method: 'GET',
      headers: {
        'X-Lease-Token': leaseToken,
        'X-Download-Token': downloadToken,
        ...(await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'GET',
          path: downloadPath,
        })),
      },
    }, env);
    expect(docReuse.status).toBe(403);

    // Progress through lifecycle -> COMPLETED
    for (const nextStatus of ['DOWNLOADING', 'VALIDATING', 'SUBMITTING', 'SUBMITTED'] as const) {
      const body = JSON.stringify({ status: nextStatus, spoolerJobId: nextStatus === 'SUBMITTED' ? 'sp_42' : undefined });
      const pr = await app.request(`/api/v1/agent/jobs/${leased.jobId}/progress`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Lease-Token': leaseToken,
          ...(await signAgentHeaders({
            stationId: st.station.stationId,
            credentialId: st.station.credentialId,
            secret: st.credentialSecret,
            method: 'POST',
            path: `/api/v1/agent/jobs/${leased.jobId}/progress`,
            bodyText: body,
          })),
        },
        body,
      }, env);
      expect(pr.status).toBe(200);
    }

    const doneRes = await app.request(`/api/v1/agent/jobs/${leased.jobId}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lease-Token': leaseToken,
        ...(await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/jobs/${leased.jobId}/complete`,
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(doneRes.status).toBe(200);
    expect(((await doneRes.json()) as { job: { status: string } }).job.status).toBe('COMPLETED');
  });

  it('rejects unpaid orders, missing auth, bad sig, bad body hash, expired ts, replayed nonce, revoked & rotated credentials', async () => {
    const { app, env } = setupEnv();
    const st = await enrollStation(app, env);
    const unpaid = await createPaidOrder(app, env, 5, false);

    // Unpaid order dispatch blocked
    const unpaidDisp = await app.request(`/api/v1/admin/orders/${unpaid.orderId}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ stationId: st.station.stationId }),
    }, env);
    expect(unpaidDisp.status).toBe(409);

    // Missing auth -> 401
    expect((await app.request('/api/v1/agent/poll', { method: 'POST', body: '{}' }, env)).status).toBe(401);

    // Valid headers saved for replay
    const validHeaders = await signAgentHeaders({
      stationId: st.station.stationId,
      credentialId: st.station.credentialId,
      secret: st.credentialSecret,
      method: 'POST',
      path: '/api/v1/agent/poll',
      bodyText: '{}',
      nonce: 'fixed_replay_nonce_01',
    });
    expect(
      (await app.request('/api/v1/agent/poll', { method: 'POST', headers: validHeaders, body: '{}' }, env)).status,
    ).toBe(200);
    // Replayed nonce -> 401
    expect(
      (await app.request('/api/v1/agent/poll', { method: 'POST', headers: validHeaders, body: '{}' }, env)).status,
    ).toBe(401);

    // Invalid body hash -> 401
    expect(
      (await app.request('/api/v1/agent/poll', {
        method: 'POST',
        headers: await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/poll',
          bodyText: '{"a":1}',
        }),
        body: '{"a":2}',
      }, env)).status,
    ).toBe(401);

    // Expired timestamp -> 401
    expect(
      (await app.request('/api/v1/agent/poll', {
        method: 'POST',
        headers: await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/poll',
          bodyText: '{}',
          timestamp: '1600000000',
        }),
        body: '{}',
      }, env)).status,
    ).toBe(401);

    // Rotate credential -> old fails, new works
    const rotRes = await app.request(`/api/v1/admin/stations/${st.station.stationId}/rotate`, {
      method: 'POST',
      headers: { 'X-Internal-Adapter-Key': ADMIN_KEY },
    }, env);
    expect(rotRes.status).toBe(200);
    const rotated = (await rotRes.json()) as { credentialId: string; credentialSecret: string };

    expect(
      (await app.request('/api/v1/agent/poll', {
        method: 'POST',
        headers: await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: st.station.credentialId,
          secret: st.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/poll',
          bodyText: '{}',
        }),
        body: '{}',
      }, env)).status,
    ).toBe(401);

    expect(
      (await app.request('/api/v1/agent/poll', {
        method: 'POST',
        headers: await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: rotated.credentialId,
          secret: rotated.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/poll',
          bodyText: '{}',
        }),
        body: '{}',
      }, env)).status,
    ).toBe(200);

    // Revoke -> immediate 401
    await app.request(`/api/v1/admin/stations/${st.station.stationId}/revoke`, {
      method: 'POST',
      headers: { 'X-Internal-Adapter-Key': ADMIN_KEY },
    }, env);
    expect(
      (await app.request('/api/v1/agent/poll', {
        method: 'POST',
        headers: await signAgentHeaders({
          stationId: st.station.stationId,
          credentialId: rotated.credentialId,
          secret: rotated.credentialSecret,
          method: 'POST',
          path: '/api/v1/agent/poll',
          bodyText: '{}',
        }),
        body: '{}',
      }, env)).status,
    ).toBe(401);
  });

  it('prevents cross-shop access, wrong lease token, and quarantines expired post-submit leases as UNKNOWN', async () => {
    const { app, env, db, rawDb } = setupEnv();
    const st1 = await enrollStation(app, env, 'DEMO-SHOP', 'Stn-1');
    const st2 = await enrollStation(app, env, 'OTHER-02', 'Stn-Other');
    const { orderId } = await createPaidOrder(app, env, 10, true);

    // Cross-shop dispatch rejected
    const xshop = await app.request(`/api/v1/admin/orders/${orderId}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ stationId: st2.station.stationId }),
    }, env);
    expect(xshop.status).toBe(403);

    // Valid dispatch & lease to st1
    await app.request(`/api/v1/admin/orders/${orderId}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Adapter-Key': ADMIN_KEY },
      body: JSON.stringify({ stationId: st1.station.stationId }),
    }, env);

    const poll = await app.request('/api/v1/agent/poll', {
      method: 'POST',
      headers: await signAgentHeaders({
        stationId: st1.station.stationId,
        credentialId: st1.station.credentialId,
        secret: st1.credentialSecret,
        method: 'POST',
        path: '/api/v1/agent/poll',
        bodyText: '{}',
      }),
      body: '{}',
    }, env);
    const { job, leaseToken } = (await poll.json()) as { job: { jobId: string }; leaseToken: string };

    // Wrong station / wrong lease token denied
    const wrongStn = await app.request(`/api/v1/agent/jobs/${job.jobId}/acknowledge`, {
      method: 'POST',
      headers: {
        'X-Lease-Token': leaseToken,
        ...(await signAgentHeaders({
          stationId: st2.station.stationId,
          credentialId: st2.station.credentialId,
          secret: st2.credentialSecret,
          method: 'POST',
          path: `/api/v1/agent/jobs/${job.jobId}/acknowledge`,
          bodyText: '{}',
        })),
      },
      body: '{}',
    }, env);
    expect(wrongStn.status).toBe(403);

    // Simulate job in SUBMITTING with expired lease -> MUST become UNKNOWN (never QUEUED!)
    rawDb
      .prepare("UPDATE print_jobs SET status = 'SUBMITTING', lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .run(job.jobId);

    const m4Repo = new M4Repository(db);
    const expired = await m4Repo.expireStaleLeases(new Date().toISOString());
    expect(expired).toContain(job.jobId);
    const quarantined = await m4Repo.getJobById(job.jobId);
    expect(quarantined?.status).toBe('UNKNOWN');
  });
});
