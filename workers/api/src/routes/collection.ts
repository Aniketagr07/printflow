/**
 * M7.2 Smart Collection & QR Locker Simulation Routes.
 *
 * Security invariants:
 * - Student endpoints require valid `pf_order_access` HttpOnly cookie or bearer token
 *   with strict Origin CSRF validation on mutations.
 * - Collection tokens are 256-bit CSPRNG (`pfcol_...`), stored ONLY as SHA-256 hashes,
 *   returned ONCE at session creation, single-use, and never logged.
 * - Only orders that are PAID with COMPLETED print job in explicit SIMULATED mode
 *   (`spooler_job_id` prefixed `sim_`) may enter collection.
 * - Door CLOSE never auto-marks collection confirmed; explicit confirmation required.
 * - Operator endpoints require `X-Internal-Adapter-Key`.
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  CollectionRepository,
  type CollectionSessionRow,
  type LockerCompartmentRow,
} from '../database/collectionRepository';
import { LockerCommandRepository } from '../database/lockerCommandRepository';
import { M3Repository, type OrderRow } from '../database/m3Repository';
import { M4Repository } from '../database/m4Repository';
import { M6Repository } from '../database/m6Repository';
import { PrintFlowRepository } from '../database/repository';
import { createRateLimiter } from '../middleware/rateLimit';
import {
  extractBearerToken,
  generateCollectionToken,
  generateId,
  sha256HexText,
  timingSafeEqualHex,
} from '../security/crypto';
import {
  ORDER_ACCESS_COOKIE_NAME,
  extractCookieValue,
  isAllowedOrigin,
} from '../security/orderCookie';
import type { ApiErrorResponse, AppEnv } from '../types';

const DEFAULT_COLLECTION_TTL_SECONDS = 3600;

const unlockSchema = z.object({
  shopId: z.string().trim().min(2).max(64),
  collectionToken: z.string().trim().min(8).max(200),
  compartmentId: z.string().trim().min(2).max(64).optional(),
});

const doorEventSchema = z.object({
  compartmentId: z.string().trim().min(2).max(64),
  eventType: z.enum(['OPEN', 'CLOSE', 'TIMEOUT', 'SENSOR_FAULT']),
});

export const collectionRoute = new Hono<AppEnv>();
collectionRoute.use('*', createRateLimiter('collection_api'));

function errorJson(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 503,
  code: string,
  message: string,
) {
  const body: ApiErrorResponse = {
    error: {
      code,
      message,
      requestId: c.get('requestId') ?? crypto.randomUUID(),
      timestamp: new Date().toISOString(),
    },
  };
  return c.json(body, status);
}

async function verifyOperatorKey(c: Context<AppEnv>): Promise<boolean> {
  const configured = c.env.INTERNAL_PROCESSOR_SECRET;
  const presented = c.req.header('x-internal-adapter-key');
  if (!configured || !presented) return false;
  const expected = await sha256HexText(configured);
  const actual = await sha256HexText(presented);
  return timingSafeEqualHex(expected, actual);
}

async function verifyOrderCredential(
  c: Context<AppEnv>,
  m6Repo: M6Repository,
  order: OrderRow,
): Promise<Response | null> {
  const bearerToken = extractBearerToken(c.req.header('authorization'));
  const cookieToken = bearerToken
    ? null
    : extractCookieValue(c.req.header('cookie'), ORDER_ACCESS_COOKIE_NAME);
  const token = bearerToken ?? cookieToken;
  const viaCookie = !bearerToken && Boolean(cookieToken);

  if (!token) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Order access credential is required.');
  }
  const method = c.req.method.toUpperCase();
  if (viaCookie && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    if (!isAllowedOrigin(c.req.header('origin'), c.env.CORS_ALLOWED_ORIGINS)) {
      return errorJson(
        c,
        403,
        'CSRF_REJECTED',
        'Cross-origin or missing Origin header rejected for cookie-authenticated request.',
      );
    }
  }
  const stored = await m6Repo.getStudentOrderToken(order.id);
  if (!stored) {
    return errorJson(c, 403, 'FORBIDDEN', 'No valid access token exists for this order.');
  }
  const presentedHash = await sha256HexText(token);
  if (!timingSafeEqualHex(presentedHash, stored.token_hash)) {
    return errorJson(c, 403, 'FORBIDDEN', 'Invalid order access token.');
  }
  if (stored.shop_id !== order.shop_id) {
    return errorJson(c, 403, 'SHOP_MISMATCH', 'Order token does not match order shop.');
  }
  if (stored.revoked_at !== null) {
    return errorJson(c, 403, 'TOKEN_REVOKED', 'Order access token has been revoked.');
  }
  if (Date.parse(stored.expires_at) <= Date.now()) {
    return errorJson(c, 410, 'TOKEN_EXPIRED', 'Order access token has expired.');
  }
  return null;
}

function serializeCollection(row: CollectionSessionRow, comp: LockerCompartmentRow | null) {
  return {
    collectionSessionId: row.id,
    orderId: row.order_id,
    shopId: row.shop_id,
    printJobId: row.print_job_id,
    compartmentId: row.compartment_id,
    compartmentLabel: comp?.display_label ?? row.compartment_id,
    lockerBankId: comp?.locker_bank_id ?? 'locker_bank_demo_01',
    compartmentStatus: comp?.status ?? null,
    doorState: comp?.door_state ?? null,
    completionMode: row.completion_mode,
    status: row.status,
    tokenConsumedAt: row.token_consumed_at,
    unlockedAt: row.unlocked_at,
    doorOpenedAt: row.door_opened_at,
    doorClosedAt: row.door_closed_at,
    collectedAt: row.collected_at,
    revokedAt: row.revoked_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    simulationNotice: 'Simulated locker collection only — no physical lock or pages involved.',
  };
}

// ---------------------------------------------------------------------------
// Student Collection Endpoints (require order-access cookie or bearer)
// ---------------------------------------------------------------------------

collectionRoute.post('/orders/:id/collection', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');

  const m3Repo = new M3Repository(c.env.DB);
  const m4Repo = new M4Repository(c.env.DB);
  const m6Repo = new M6Repository(c.env.DB);
  const colRepo = new CollectionRepository(c.env.DB);

  const order = await m3Repo.getOrderById(c.req.param('id'));
  if (!order) return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');

  const authErr = await verifyOrderCredential(c, m6Repo, order);
  if (authErr) return authErr;

  // Idempotent replay: never re-disclose raw token!
  const existing = await colRepo.getByOrderId(order.id);
  if (existing) {
    const comp = await colRepo.getCompartment(existing.compartment_id);
    return c.json({
      collection: serializeCollection(existing, comp),
      idempotentReplay: true,
      requestId: c.get('requestId'),
    });
  }

  // Strict eligibility checks
  if (order.status !== 'PAID') {
    return errorJson(
      c,
      409,
      'ORDER_NOT_PAID',
      `Only PAID orders can enter collection (current status: ${order.status}).`,
    );
  }
  const printJob = await m4Repo.getJobByOrderId(order.id);
  if (!printJob) {
    return errorJson(c, 409, 'PRINT_JOB_MISSING', 'No print job exists for this order.');
  }
  if (printJob.status !== 'COMPLETED') {
    return errorJson(
      c,
      409,
      'PRINT_NOT_COMPLETED',
      `Order cannot enter collection while print job is '${printJob.status}'.`,
    );
  }
  if (!printJob.spooler_job_id || !printJob.spooler_job_id.startsWith('sim_')) {
    return errorJson(
      c,
      422,
      'UNSUPPORTED_COMPLETION_MODE',
      'M7.2 collection simulation requires explicit SIMULATED print completion.',
    );
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const compartment = await colRepo.allocateCompartmentAtomic(order.shop_id, order.id, nowIso);
  if (!compartment) {
    return errorJson(
      c,
      409,
      'NO_COMPARTMENT_AVAILABLE',
      'No available locker compartments for this shop. Please try again shortly.',
    );
  }

  const rawToken = generateCollectionToken();
  const tokenHash = await sha256HexText(rawToken);
  const expiresAt = new Date(now.getTime() + DEFAULT_COLLECTION_TTL_SECONDS * 1000).toISOString();

  const session = await colRepo.createCollectionSession({
    id: generateId('col'),
    orderId: order.id,
    shopId: order.shop_id,
    printJobId: printJob.id,
    compartmentId: compartment.id,
    tokenHash,
    expiresAt,
    nowIso,
  });

  await colRepo.appendEvent({
    compartmentId: compartment.id,
    shopId: order.shop_id,
    orderId: order.id,
    collectionSessionId: session.id,
    eventType: 'RESERVED',
    actorType: 'SYSTEM',
    metadata: { completionMode: 'SIMULATED' },
    nowIso,
  });

  return c.json(
    {
      collection: serializeCollection(session, compartment),
      // Returned ONCE; NEVER stored in plaintext, logs, or re-disclosed on GET/replay.
      collectionToken: rawToken,
      qrPayload: rawToken,
      idempotentReplay: false,
      requestId: c.get('requestId'),
    },
    201,
  );
});

collectionRoute.get('/orders/:id/collection', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');

  const m3Repo = new M3Repository(c.env.DB);
  const m6Repo = new M6Repository(c.env.DB);
  const colRepo = new CollectionRepository(c.env.DB);

  const order = await m3Repo.getOrderById(c.req.param('id'));
  if (!order) return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');

  const authErr = await verifyOrderCredential(c, m6Repo, order);
  if (authErr) return authErr;

  const session = await colRepo.getByOrderId(order.id);
  if (!session) {
    return errorJson(c, 404, 'COLLECTION_NOT_FOUND', 'No collection session exists for this order.');
  }
  const comp = await colRepo.getCompartment(session.compartment_id);
  return c.json({
    collection: serializeCollection(session, comp),
    requestId: c.get('requestId'),
  });
});

collectionRoute.post('/orders/:id/collection/confirm', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');

  const m3Repo = new M3Repository(c.env.DB);
  const m6Repo = new M6Repository(c.env.DB);
  const colRepo = new CollectionRepository(c.env.DB);

  const order = await m3Repo.getOrderById(c.req.param('id'));
  if (!order) return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');

  const authErr = await verifyOrderCredential(c, m6Repo, order);
  if (authErr) return authErr;

  const result = await colRepo.confirmCollection(order.id, new Date().toISOString());
  if (!result) {
    return errorJson(
      c,
      409,
      'COLLECTION_NOT_UNLOCKED',
      'Collection can only be confirmed after the locker has been unlocked.',
    );
  }
  const comp = await colRepo.getCompartment(result.session.compartment_id);
  return c.json({
    collection: serializeCollection(result.session, comp),
    alreadyCollected: result.alreadyCollected,
    requestId: c.get('requestId'),
  });
});

collectionRoute.post('/orders/:id/collection/revoke', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');

  const m3Repo = new M3Repository(c.env.DB);
  const m6Repo = new M6Repository(c.env.DB);
  const colRepo = new CollectionRepository(c.env.DB);

  const order = await m3Repo.getOrderById(c.req.param('id'));
  if (!order) return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');

  const authErr = await verifyOrderCredential(c, m6Repo, order);
  if (authErr) return authErr;

  const nowIso = new Date().toISOString();
  const revoked = await colRepo.revokeToken(order.id, nowIso);
  if (!revoked) {
    return errorJson(c, 409, 'TOKEN_NOT_REVOCABLE', 'No active unconsumed collection token found.');
  }
  const sess = await colRepo.getByOrderId(order.id);
  if (sess) {
    await colRepo.appendEvent({
      compartmentId: sess.compartment_id,
      shopId: sess.shop_id,
      orderId: sess.order_id,
      collectionSessionId: sess.id,
      eventType: 'TOKEN_REVOKED',
      actorType: 'STUDENT',
      nowIso,
    });
  }
  return c.json({ revoked: true, orderId: order.id, requestId: c.get('requestId') });
});

/**
 * POST /api/v1/orders/:id/collection/reissue
 * Secure recovery: never retrieves old token from hash.
 * Atomically revokes previous unconsumed READY token and issues a fresh 256-bit token
 * bound to the exact same compartment.
 */
collectionRoute.post('/orders/:id/collection/reissue', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');

  const m3Repo = new M3Repository(c.env.DB);
  const m6Repo = new M6Repository(c.env.DB);
  const colRepo = new CollectionRepository(c.env.DB);

  const order = await m3Repo.getOrderById(c.req.param('id'));
  if (!order) return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');

  const authErr = await verifyOrderCredential(c, m6Repo, order);
  if (authErr) return authErr;

  if (order.status !== 'PAID') {
    return errorJson(c, 409, 'ORDER_NOT_PAID', 'Order is no longer eligible for collection.');
  }

  const existing = await colRepo.getByOrderId(order.id);
  if (!existing) {
    return errorJson(c, 404, 'COLLECTION_NOT_FOUND', 'No collection session exists for this order.');
  }
  if (existing.status !== 'READY' || existing.token_consumed_at !== null || existing.revoked_at !== null) {
    return errorJson(
      c,
      409,
      'REISSUE_NOT_ALLOWED',
      `Cannot reissue token in state '${existing.status}'. Operator reconciliation required.`,
    );
  }

  const comp = await colRepo.getCompartment(existing.compartment_id);
  if (!comp || comp.status === 'FAULT' || comp.status === 'OUT_OF_SERVICE') {
    return errorJson(
      c,
      409,
      'COMPARTMENT_UNAVAILABLE',
      'Assigned compartment is faulted or out of service; operator reconciliation required.',
    );
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const newRawToken = generateCollectionToken();
  const newTokenHash = await sha256HexText(newRawToken);
  const newExpiresAt = new Date(now.getTime() + DEFAULT_COLLECTION_TTL_SECONDS * 1000).toISOString();

  const updated = await colRepo.reissueTokenAtomic({
    orderId: order.id,
    shopId: order.shop_id,
    newTokenHash,
    newExpiresAt,
    nowIso,
  });
  if (!updated) {
    return errorJson(
      c,
      409,
      'REISSUE_CONFLICT',
      'Concurrent reissuance or state change occurred. Please refresh and try again.',
    );
  }

  await colRepo.appendEvent({
    compartmentId: updated.compartment_id,
    shopId: updated.shop_id,
    orderId: updated.order_id,
    collectionSessionId: updated.id,
    eventType: 'TOKEN_REISSUED',
    actorType: 'STUDENT',
    metadata: { completionMode: 'SIMULATED' },
    nowIso,
  });

  return c.json({
    collection: serializeCollection(updated, comp),
    collectionToken: newRawToken,
    qrPayload: newRawToken,
    reissued: true,
    requestId: c.get('requestId'),
  });
});

// ---------------------------------------------------------------------------
// Simulated QR Scanner / Locker Controller Unlock Endpoint
// ---------------------------------------------------------------------------

collectionRoute.post('/collection/unlock', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  const parsed = unlockSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', 'Valid shopId and collectionToken are required.');
  }

  const baseRepo = new PrintFlowRepository(c.env.DB);
  const colRepo = new CollectionRepository(c.env.DB);
  const shop = await baseRepo.findActiveShop(parsed.data.shopId);
  if (!shop) {
    return errorJson(c, 404, 'SHOP_NOT_FOUND', 'Active shop not found.');
  }

  const tokenHash = await sha256HexText(parsed.data.collectionToken);
  const session = await colRepo.getByTokenHash(tokenHash);
  if (!session || !timingSafeEqualHex(tokenHash, session.token_hash)) {
    return errorJson(c, 403, 'INVALID_TOKEN', 'Invalid collection token.');
  }
  if (session.shop_id !== shop.id) {
    return errorJson(c, 403, 'SHOP_MISMATCH', 'Collection token does not belong to this shop.');
  }
  if (parsed.data.compartmentId && parsed.data.compartmentId !== session.compartment_id) {
    return errorJson(
      c,
      403,
      'COMPARTMENT_MISMATCH',
      'Collection token is not bound to the requested compartment.',
    );
  }
  if (session.revoked_at !== null || session.status === 'REVOKED') {
    return errorJson(c, 403, 'TOKEN_REVOKED', 'Collection token has been revoked.');
  }
  const nowIso = new Date().toISOString();
  if (Date.parse(session.expires_at) <= Date.parse(nowIso)) {
    return errorJson(c, 410, 'TOKEN_EXPIRED', 'Collection token has expired.');
  }
  if (session.token_consumed_at !== null || session.status !== 'READY') {
    return errorJson(c, 409, 'TOKEN_ALREADY_USED', 'Collection token has already been used.');
  }

  const unlocked = await colRepo.consumeTokenAndUnlockAtomic(
    session.id,
    session.compartment_id,
    nowIso,
  );
  if (!unlocked) {
    await colRepo.appendEvent({
      compartmentId: session.compartment_id,
      shopId: session.shop_id,
      orderId: session.order_id,
      collectionSessionId: session.id,
      eventType: 'UNLOCK_FAILED',
      actorType: 'SIMULATOR',
      nowIso,
    });
    return errorJson(
      c,
      409,
      'UNLOCK_UNCERTAIN_OR_CONFLICT',
      'Unlock could not be completed atomically. Do not retry automatically; operator check required.',
    );
  }

  const cmdRepo = new LockerCommandRepository(c.env.DB);
  const comp = await colRepo.getCompartment(session.compartment_id);
  const command = await cmdRepo.enqueueCommand({
    id: generateId('lcmd'),
    shopId: session.shop_id,
    lockerBankId: comp?.locker_bank_id ?? 'locker_bank_demo_01',
    compartmentId: session.compartment_id,
    orderId: session.order_id,
    collectionSessionId: session.id,
    commandType: 'UNLOCK',
    idempotencyKey: `unlock:${session.id}`,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    nowIso,
  });

  await colRepo.appendEvent({
    compartmentId: session.compartment_id,
    shopId: session.shop_id,
    orderId: session.order_id,
    collectionSessionId: session.id,
    eventType: 'UNLOCK_ISSUED',
    actorType: 'SIMULATOR',
    metadata: { completionMode: 'SIMULATED', commandId: command.id },
    nowIso,
  });

  const updated = await colRepo.getByOrderId(session.order_id);
  return c.json({
    unlocked: true,
    compartmentId: session.compartment_id,
    commandId: command.id,
    collection: updated ? serializeCollection(updated, comp) : null,
    simulationNotice: 'Simulated unlock only — no physical lock was energized.',
    requestId: c.get('requestId'),
  });
});

// ---------------------------------------------------------------------------
// Operator / Simulator Locker Endpoints (require X-Internal-Adapter-Key)
// ---------------------------------------------------------------------------

collectionRoute.post('/collection/door-event', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyOperatorKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  const parsed = doorEventSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', 'Valid compartmentId and eventType required.');
  }

  const colRepo = new CollectionRepository(c.env.DB);
  const updated = await colRepo.recordDoorEvent({
    compartmentId: parsed.data.compartmentId,
    eventType: parsed.data.eventType,
    nowIso: new Date().toISOString(),
    actorType: 'SIMULATOR',
  });
  if (!updated) return errorJson(c, 404, 'COMPARTMENT_NOT_FOUND', 'Compartment not found.');

  return c.json({ compartment: updated, requestId: c.get('requestId') });
});

collectionRoute.get('/admin/lockers', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyOperatorKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }
  const colRepo = new CollectionRepository(c.env.DB);
  const compartments = await colRepo.listCompartments();
  return c.json({ compartments, requestId: c.get('requestId') });
});

collectionRoute.get('/admin/lockers/events', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyOperatorKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }
  const colRepo = new CollectionRepository(c.env.DB);
  const events = await colRepo.listEvents(100, c.req.query('compartmentId'));
  return c.json({ events, requestId: c.get('requestId') });
});

collectionRoute.post('/admin/lockers/:compartmentId/fault', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyOperatorKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }
  const colRepo = new CollectionRepository(c.env.DB);
  const updated = await colRepo.setCompartmentFault(
    c.req.param('compartmentId'),
    true,
    new Date().toISOString(),
  );
  if (!updated) return errorJson(c, 404, 'COMPARTMENT_NOT_FOUND', 'Compartment not found.');
  return c.json({ compartment: updated, requestId: c.get('requestId') });
});

collectionRoute.post('/admin/lockers/:compartmentId/clear-fault', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyOperatorKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }
  const colRepo = new CollectionRepository(c.env.DB);
  const updated = await colRepo.setCompartmentFault(
    c.req.param('compartmentId'),
    false,
    new Date().toISOString(),
  );
  if (!updated) return errorJson(c, 404, 'COMPARTMENT_NOT_FOUND', 'Compartment not found.');
  return c.json({ compartment: updated, requestId: c.get('requestId') });
});

collectionRoute.post('/admin/lockers/:compartmentId/open', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyOperatorKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }
  const colRepo = new CollectionRepository(c.env.DB);
  const compId = c.req.param('compartmentId');
  const comp = await colRepo.getCompartment(compId);
  if (!comp) return errorJson(c, 404, 'COMPARTMENT_NOT_FOUND', 'Compartment not found.');
  const nowIso = new Date().toISOString();
  await colRepo.appendEvent({
    compartmentId: compId,
    shopId: comp.shop_id,
    orderId: comp.assigned_order_id,
    eventType: 'ADMIN_OPEN',
    actorType: 'OPERATOR',
    metadata: { manualOperatorOverride: true, simulatedOnly: true },
    nowIso,
  });
  return c.json({
    opened: true,
    compartmentId: compId,
    simulatedOnly: true,
    note: 'Manual operator override logged; student collection token was NOT consumed or forged.',
    requestId: c.get('requestId'),
  });
});
