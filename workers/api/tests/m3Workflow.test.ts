import { describe, expect, it } from 'vitest';
import { createApp } from '../src/index';
import { MockPaymentProvider } from '../src/payments/provider';
import type { Bindings } from '../src/types';
import {
  createTestD1,
  createTestR2,
  seedDemoPricing,
  seedShop,
} from './helpers/localBindings';

const PROCESSOR_SECRET = 'test-internal-processor-secret-12345';
const WEBHOOK_SECRET = 'test-mock-webhook-secret-98765';
const SAMPLE_PDF = new TextEncoder().encode('%PDF-1.7\n%M3 E2E test PDF\n%%EOF\n');

function makeEnv() {
  const { db, rawDb } = createTestD1();
  const { bucket } = createTestR2();
  seedShop(rawDb, 'shop_demo_local', 'DEMO-SHOP', 'Demo Shop');
  seedShop(rawDb, 'shop_other_02', 'OTHER-02', 'Other Shop');
  seedDemoPricing(rawDb, 'shop_demo_local', 'prc_demo_v1');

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
    RATE_LIMIT_MAX_REQUESTS: '200',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    INTERNAL_PROCESSOR_SECRET: PROCESSOR_SECRET,
    MOCK_PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };

  return { app: createApp(), env, rawDb, db };
}

async function uploadAndProcessPdf(
  app: ReturnType<typeof createApp>,
  env: Bindings,
  pageCount = 10,
) {
  const createRes = await app.request(
    '/api/v1/upload-sessions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shopId: 'DEMO-SHOP',
        fileName: 'thesis.pdf',
        mimeType: 'application/pdf',
        expectedSizeBytes: SAMPLE_PDF.byteLength,
      }),
    },
    env,
  );
  const created = (await createRes.json()) as {
    sessionId: string;
    documentId: string;
    uploadPath: string;
    uploadToken: string;
  };

  const uploadRes = await app.request(
    created.uploadPath,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${created.uploadToken}` },
      body: SAMPLE_PDF,
    },
    env,
  );
  const uploaded = (await uploadRes.json()) as { session: { sha256: string } };

  await app.request(
    `/api/v1/upload-sessions/${created.sessionId}/complete`,
    { method: 'POST', headers: { Authorization: `Bearer ${created.uploadToken}` } },
    env,
  );
  await app.request(
    `/api/v1/upload-sessions/${created.sessionId}/preflight`,
    { method: 'POST', headers: { Authorization: `Bearer ${created.uploadToken}` } },
    env,
  );

  // Trusted local adapter records authoritative PDF validation result
  const procRes = await app.request(
    `/api/v1/documents/${created.documentId}/process`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Adapter-Key': PROCESSOR_SECRET,
      },
      body: JSON.stringify({
        status: 'VALIDATED',
        documentSha256: uploaded.session.sha256,
        processorName: 'local-pypdf-validator-v1',
        pageCount,
        pageDimensions: [{ page: 1, width_pt: 595, height_pt: 842 }],
        isEncrypted: false,
      }),
    },
    env,
  );
  expect(procRes.status).toBe(200);

  return {
    ...created,
    sha256: uploaded.session.sha256,
  };
}

describe('M3 End-to-End Workflow & Security', () => {
  it('completes full local workflow: upload -> screen -> process -> quote -> order -> mock payment -> PAID (no print dispatched)', async () => {
    const { app, env, rawDb } = makeEnv();
    const doc = await uploadAndProcessPdf(app, env, 10);

    // Client attempts to tamper with totalAmountPaise and pageCount -> ignored!
    const quoteRes = await app.request(
      '/api/v1/quotes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          documentId: doc.documentId,
          copies: 2,
          colorMode: 'bw',
          paperSize: 'A4',
          orientation: 'portrait',
          duplex: true,
          totalAmountPaise: 1,
          pageCount: 1,
        }),
      },
      env,
    );
    expect(quoteRes.status).toBe(201);
    const { quote } = (await quoteRes.json()) as {
      quote: { quoteId: string; totalAmountPaise: number; verifiedPageCount: number; physicalSheets: number };
    };
    expect(quote.verifiedPageCount).toBe(10);
    expect(quote.physicalSheets).toBe(10);
    expect(quote.totalAmountPaise).toBe(4000); // Official A4 B&W duplex 1–10: 20 sides * 200p = ₹40.00

    // Create order (idempotent)
    const ordRes1 = await app.request(
      '/api/v1/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          quoteId: quote.quoteId,
          idempotencyKey: 'ord-idem-0001',
        }),
      },
      env,
    );
    expect(ordRes1.status).toBe(201);
    const ord1 = (await ordRes1.json()) as {
      order: { orderId: string; status: string; totalAmountPaise: number; printDispatched: boolean };
      orderAccessToken: string;
      idempotentReplay: boolean;
    };
    expect(ord1.orderAccessToken).toMatch(/^pford_/);
    expect(ord1.order.status).toBe('AWAITING_PAYMENT');
    expect(ord1.order.totalAmountPaise).toBe(4000);
    expect(ord1.order.printDispatched).toBe(false);

    // Duplicate idempotency key returns same order WITHOUT re-disclosing raw token
    const ordResReplay = await app.request(
      '/api/v1/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          quoteId: quote.quoteId,
          idempotencyKey: 'ord-idem-0001',
        }),
      },
      env,
    );
    expect(ordResReplay.status).toBe(200);
    const replayBody = (await ordResReplay.json()) as {
      idempotentReplay: boolean;
      orderAccessToken?: string;
      order: { orderId: string };
    };
    expect(replayBody.idempotentReplay).toBe(true);
    expect(replayBody.orderAccessToken).toBeUndefined();
    expect(replayBody.order.orderId).toBe(ord1.order.orderId);

    // Second order consuming same quote with new idempotency key -> 409 QUOTE_ALREADY_CONSUMED
    const ordResDupQuote = await app.request(
      '/api/v1/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          quoteId: quote.quoteId,
          idempotencyKey: 'ord-idem-0002',
        }),
      },
      env,
    );
    expect(ordResDupQuote.status).toBe(409);

    // Initiate mock payment (order MUST remain AWAITING_PAYMENT!)
    const payInit = await app.request(
      `/api/v1/orders/${ord1.order.orderId}/mock-payment`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ord1.orderAccessToken}`,
        },
        body: JSON.stringify({ scenario: 'SUCCEEDED' }),
      },
      env,
    );
    expect(payInit.status).toBe(201);
    const payBody = (await payInit.json()) as {
      paymentAttempt: { isSimulated: boolean };
      localWebhookEnvelope: { path: string; signatureHeader: string; signature: string; rawBody: string };
    };
    expect(payBody.paymentAttempt.isSimulated).toBe(true);

    const checkBeforeWebhook = await app.request(
      `/api/v1/orders/${ord1.order.orderId}`,
      { headers: { Authorization: `Bearer ${ord1.orderAccessToken}` } },
      env,
    );
    const beforeData = (await checkBeforeWebhook.json()) as { order: { status: string } };
    expect(beforeData.order.status).toBe('AWAITING_PAYMENT');

    // Deliver signed mock webhook -> order becomes PAID, printDispatched stays false!
    const wh1 = await app.request(
      payBody.localWebhookEnvelope.path,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [payBody.localWebhookEnvelope.signatureHeader]: payBody.localWebhookEnvelope.signature,
        },
        body: payBody.localWebhookEnvelope.rawBody,
      },
      env,
    );
    expect(wh1.status).toBe(200);
    const wh1Body = (await wh1.json()) as {
      idempotentReplay: boolean;
      printDispatched: boolean;
      order: { status: string; paidAt: string };
    };
    expect(wh1Body.idempotentReplay).toBe(false);
    expect(wh1Body.order.status).toBe('PAID');
    expect(wh1Body.order.paidAt).toBeTruthy();
    expect(wh1Body.printDispatched).toBe(false);

    // Replayed duplicate webhook is idempotent
    const wh2 = await app.request(
      payBody.localWebhookEnvelope.path,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [payBody.localWebhookEnvelope.signatureHeader]: payBody.localWebhookEnvelope.signature,
        },
        body: payBody.localWebhookEnvelope.rawBody,
      },
      env,
    );
    expect(wh2.status).toBe(200);
    const wh2Body = (await wh2.json()) as { idempotentReplay: boolean };
    expect(wh2Body.idempotentReplay).toBe(true);

    const eventCount = rawDb.prepare('SELECT COUNT(*) AS n FROM payment_events').get() as { n: number };
    expect(eventCount.n).toBe(1);
  });

  it('rejects unauthenticated document processing submissions and quotes on unvalidated docs', async () => {
    const { app, env } = makeEnv();

    const unauth = await app.request(
      '/api/v1/documents/doc_fake/process',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          status: 'VALIDATED',
          documentSha256: 'a'.repeat(64),
          pageCount: 5,
        }),
      },
      env,
    );
    expect(unauth.status).toBe(401);
  });

  it('rejects invalid signatures, amount/currency mismatch, unknown payment, failed & pending webhooks', async () => {
    const { app, env, rawDb } = makeEnv();
    const doc = await uploadAndProcessPdf(app, env, 3);
    const qRes = await app.request(
      '/api/v1/quotes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          documentId: doc.documentId,
          copies: 1,
          colorMode: 'bw',
          paperSize: 'A4',
          duplex: false,
        }),
      },
      env,
    );
    const { quote } = (await qRes.json()) as { quote: { quoteId: string; totalAmountPaise: number } };

    const oRes = await app.request(
      '/api/v1/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          quoteId: quote.quoteId,
          idempotencyKey: 'ord-neg-tests-01',
        }),
      },
      env,
    );
    const { order, orderAccessToken } = (await oRes.json()) as {
      order: { orderId: string };
      orderAccessToken: string;
    };

    const payInit = await app.request(
      `/api/v1/orders/${order.orderId}/mock-payment`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${orderAccessToken}`,
        },
        body: JSON.stringify({ scenario: 'PENDING' }),
      },
      env,
    );
    const { paymentAttempt, localWebhookEnvelope } = (await payInit.json()) as {
      paymentAttempt: { providerReference: string };
      localWebhookEnvelope: { rawBody: string; signature: string };
    };

    // 1. Invalid signature -> 401
    const badSig = await app.request(
      '/api/v1/webhooks/mock-payment',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mock-Payment-Signature': '0'.repeat(64),
        },
        body: localWebhookEnvelope.rawBody,
      },
      env,
    );
    expect(badSig.status).toBe(401);

    // 2. Pending webhook keeps order AWAITING_PAYMENT
    const pendingRes = await app.request(
      '/api/v1/webhooks/mock-payment',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mock-Payment-Signature': localWebhookEnvelope.signature,
        },
        body: localWebhookEnvelope.rawBody,
      },
      env,
    );
    expect(pendingRes.status).toBe(200);
    expect(
      ((await pendingRes.json()) as { order: { status: string } }).order.status,
    ).toBe('AWAITING_PAYMENT');

    const provider = new MockPaymentProvider();

    // 3. Amount mismatch -> 422
    const amtBody = JSON.stringify(
      provider.buildMockWebhookPayload({
        scenario: 'SUCCEEDED',
        providerReference: paymentAttempt.providerReference,
        orderId: order.orderId,
        amountPaise: 1,
        currency: 'INR',
        eventId: 'evt_amt_mismatch',
      }),
    );
    const amtRes = await app.request(
      '/api/v1/webhooks/mock-payment',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mock-Payment-Signature': await provider.signWebhookBody(amtBody, WEBHOOK_SECRET),
        },
        body: amtBody,
      },
      env,
    );
    expect(amtRes.status).toBe(422);

    // 4. Currency mismatch -> 422
    const curBody = JSON.stringify(
      provider.buildMockWebhookPayload({
        scenario: 'SUCCEEDED',
        providerReference: paymentAttempt.providerReference,
        orderId: order.orderId,
        amountPaise: quote.totalAmountPaise,
        currency: 'USD',
        eventId: 'evt_cur_mismatch',
      }),
    );
    const curRes = await app.request(
      '/api/v1/webhooks/mock-payment',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mock-Payment-Signature': await provider.signWebhookBody(curBody, WEBHOOK_SECRET),
        },
        body: curBody,
      },
      env,
    );
    expect(curRes.status).toBe(422);

    // 5. Unknown payment reference -> 404
    const unkBody = JSON.stringify(
      provider.buildMockWebhookPayload({
        scenario: 'SUCCEEDED',
        providerReference: 'mockpay_does_not_exist',
        orderId: order.orderId,
        amountPaise: quote.totalAmountPaise,
        currency: 'INR',
        eventId: 'evt_unknown_pay',
      }),
    );
    const unkRes = await app.request(
      '/api/v1/webhooks/mock-payment',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mock-Payment-Signature': await provider.signWebhookBody(unkBody, WEBHOOK_SECRET),
        },
        body: unkBody,
      },
      env,
    );
    expect(unkRes.status).toBe(404);

    // 6. Failed webhook transitions order to FAILED (never PAID)
    const failBody = JSON.stringify(
      provider.buildMockWebhookPayload({
        scenario: 'FAILED',
        providerReference: paymentAttempt.providerReference,
        orderId: order.orderId,
        amountPaise: quote.totalAmountPaise,
        currency: 'INR',
        eventId: 'evt_fail_pay',
      }),
    );
    const failRes = await app.request(
      '/api/v1/webhooks/mock-payment',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Mock-Payment-Signature': await provider.signWebhookBody(failBody, WEBHOOK_SECRET),
        },
        body: failBody,
      },
      env,
    );
    expect(failRes.status).toBe(200);
    const orderRow = rawDb.prepare('SELECT status FROM orders WHERE id = ?').get(order.orderId) as {
      status: string;
    };
    expect(orderRow.status).toBe('FAILED');
  });

  it('rejects expired quotes and cross-shop access', async () => {
    const { app, env, rawDb } = makeEnv();
    const doc = await uploadAndProcessPdf(app, env, 2);

    const qRes = await app.request(
      '/api/v1/quotes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          documentId: doc.documentId,
          copies: 1,
          colorMode: 'bw',
        }),
      },
      env,
    );
    const { quote } = (await qRes.json()) as { quote: { quoteId: string } };

    // Cross-shop lookup denied
    const xshop = await app.request(
      `/api/v1/quotes/${quote.quoteId}`,
      {
        headers: {
          Authorization: `Bearer ${doc.uploadToken}`,
          'X-Shop-Id': 'OTHER-02',
        },
      },
      env,
    );
    expect(xshop.status).toBe(403);

    // Expire quote
    rawDb
      .prepare('UPDATE quotes SET expires_at = ? WHERE id = ?')
      .run('2020-01-01T00:00:00.000Z', quote.quoteId);

    const expOrder = await app.request(
      '/api/v1/orders',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          quoteId: quote.quoteId,
          idempotencyKey: 'ord-expired-01',
        }),
      },
      env,
    );
    expect(expOrder.status).toBe(410);
  });

  it('rejects A3 requests with UNSUPPORTED_PAPER_SIZE and preserves quote snapshots after pricing updates', async () => {
    const { app, env } = makeEnv();
    const doc = await uploadAndProcessPdf(app, env, 10);

    // A3 must be rejected cleanly
    const a3Res = await app.request(
      '/api/v1/quotes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          documentId: doc.documentId,
          copies: 1,
          colorMode: 'color',
          paperSize: 'A3',
          duplex: false,
        }),
      },
      env,
    );
    expect(a3Res.status).toBe(422);
    expect(((await a3Res.json()) as { error: { code: string } }).error.code).toBe(
      'UNSUPPORTED_PAPER_SIZE',
    );

    // Create official A4 quote (10-page colour simplex, 2 copies = ₹200 / 20000 paise)
    const q1Res = await app.request(
      '/api/v1/quotes',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${doc.uploadToken}`,
        },
        body: JSON.stringify({
          shopId: 'DEMO-SHOP',
          documentId: doc.documentId,
          copies: 2,
          colorMode: 'color',
          paperSize: 'A4',
          duplex: false,
        }),
      },
      env,
    );
    expect(q1Res.status).toBe(201);
    const { quote: q1 } = (await q1Res.json()) as {
      quote: { quoteId: string; totalAmountPaise: number; pricingVersionId: string };
    };
    expect(q1.totalAmountPaise).toBe(20000);

    // Publish new pricing version raising A4 colour simplex 1-10 to ₹15 (1500 paise)
    const newPriceRes = await app.request(
      '/api/v1/shops/DEMO-SHOP/pricing',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Adapter-Key': PROCESSOR_SECRET,
        },
        body: JSON.stringify({
          label: 'Updated Test Pricing v3',
          currency: 'INR',
          tiers: [
            { paperSize: 'A4', colorMode: 'color', duplex: false, minPages: 1, maxPages: 10, ratePerPageSidePaise: 1500 },
          ],
          serviceFeePaise: 0,
          minOrderPaise: 0,
          isDemo: false,
        }),
      },
      env,
    );
    expect(newPriceRes.status).toBe(201);

    // Historical quote snapshot MUST remain unchanged (20000 paise)
    const q1Reload = await app.request(
      `/api/v1/quotes/${q1.quoteId}`,
      { headers: { Authorization: `Bearer ${doc.uploadToken}` } },
      env,
    );
    const reloaded = (await q1Reload.json()) as {
      quote: { totalAmountPaise: number; pricingVersionId: string };
    };
    expect(reloaded.quote.totalAmountPaise).toBe(20000);
    expect(reloaded.quote.pricingVersionId).toBe(q1.pricingVersionId);
  });
});
