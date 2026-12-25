import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { CollectionRepository } from '../database/collectionRepository';
import { LockerCommandRepository } from '../database/lockerCommandRepository';
import { M3Repository } from '../database/m3Repository';
import { M6Repository } from '../database/m6Repository';
import {
  M4Repository,
  type PrintJobRow,
  type PrintJobStatus,
  type StationRow,
} from '../database/m4Repository';
import { PrintFlowRepository } from '../database/repository';
import { createRateLimiter } from '../middleware/rateLimit';
import {
  decryptStationSecret,
  encryptStationSecret,
  generateDownloadToken,
  generateLeaseToken,
  generateStationSecret,
  isTimestampFresh,
  verifyStationSignature,
} from '../security/agentAuth';
import {
  generateId,
  sha256HexBytes,
  sha256HexText,
  timingSafeEqualHex,
} from '../security/crypto';
import { StorageError } from '../storage/adapter';
import { resolveDocumentStorage } from '../storage/factory';
import type { ApiErrorResponse, AppEnv } from '../types';

const DEFAULT_LEASE_TTL_SECONDS = 120;
const DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS = 120;
const DEFAULT_MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;

const enrollStationSchema = z.object({
  shopId: z.string().trim().min(2).max(64),
  name: z.string().trim().min(2).max(100),
});

const dispatchOrderSchema = z.object({
  stationId: z.string().trim().min(2).max(64),
});

const progressSchema = z.object({
  status: z.enum(['DOWNLOADING', 'VALIDATING', 'SUBMITTING', 'SUBMITTED', 'SPOOLING']),
  spoolerJobId: z.string().trim().max(128).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const completeSchema = z.object({
  spoolerJobId: z.string().trim().max(128).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const failSchema = z.object({
  status: z.enum(['FAILED', 'UNKNOWN', 'RECONCILIATION_REQUIRED', 'CANCELLED']).default('FAILED'),
  errorCode: z.string().trim().min(1).max(64),
  errorMessage: z.string().trim().min(1).max(500),
});

const reconcileSchema = z.object({
  resolution: z.enum(['COMPLETED', 'FAILED', 'CANCELLED', 'QUEUED']),
  note: z.string().trim().min(1).max(500),
});

const docProcessResultSchema = z.object({
  processingJobId: z.string().trim().min(2).max(128),
  documentSha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  status: z.enum(['VALIDATED', 'REJECTED', 'PROCESSING_FAILED']),
  processorName: z.string().trim().min(1).max(100).default('local-pypdf-validator-v1'),
  pageCount: z.number().int().positive().max(5000).nullable().optional(),
  pageDimensions: z
    .array(
      z.object({
        page: z.number().int().positive(),
        width_pt: z.number().positive(),
        height_pt: z.number().positive(),
      }),
    )
    .optional()
    .default([]),
  isEncrypted: z.boolean().optional().default(false),
  errorCode: z.string().trim().max(64).nullable().optional(),
  errorMessage: z.string().trim().max(500).nullable().optional(),
});

function errorJson(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 500 | 503,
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

async function verifyAdminKey(c: Context<AppEnv>): Promise<boolean> {
  const configured = c.env.INTERNAL_PROCESSOR_SECRET;
  const presented = c.req.header('x-internal-adapter-key');
  if (!configured || !presented) return false;
  const expected = await sha256HexText(configured);
  const actual = await sha256HexText(presented);
  return timingSafeEqualHex(expected, actual);
}

function getMasterKey(c: Context<AppEnv>): string | null {
  return c.env.STATION_KEY_ENCRYPTION_SECRET ?? null;
}

function serializeJob(job: PrintJobRow) {
  return {
    jobId: job.id,
    orderId: job.order_id,
    shopId: job.shop_id,
    stationId: job.station_id,
    documentId: job.document_id,
    documentSha256: job.document_sha256,
    printSettings: JSON.parse(job.print_settings_json),
    status: job.status,
    priority: job.priority,
    attemptCount: job.attempt_count,
    leaseExpiresAt: job.lease_expires_at,
    spoolerJobId: job.spooler_job_id,
    lastErrorCode: job.last_error_code,
    lastErrorMessage: job.last_error_message,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    completedAt: job.completed_at,
  };
}

async function authenticateAgentRequest(
  c: Context<AppEnv>,
  rawBodyBytes: Uint8Array,
): Promise<{ station: StationRow } | { response: Response }> {
  if (!c.env.DB) {
    return { response: errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding unavailable.') };
  }
  const masterKey = getMasterKey(c);
  if (!masterKey) {
    return {
      response: errorJson(
        c,
        503,
        'MASTER_KEY_MISSING',
        'STATION_KEY_ENCRYPTION_SECRET is not configured.',
      ),
    };
  }

  const stationId = c.req.header('x-station-id')?.trim();
  const credentialId = c.req.header('x-credential-id')?.trim();
  const timestamp = c.req.header('x-request-timestamp')?.trim();
  const nonce = c.req.header('x-request-nonce')?.trim();
  const bodyShaHeader = c.req.header('x-body-sha256')?.trim().toLowerCase();
  const signature = c.req.header('x-station-signature')?.trim();

  if (!stationId || !credentialId || !timestamp || !nonce || !bodyShaHeader || !signature) {
    return {
      response: errorJson(
        c,
        401,
        'MISSING_AGENT_AUTH',
        'Missing required station authentication headers.',
      ),
    };
  }

  if (!isTimestampFresh(timestamp)) {
    return {
      response: errorJson(
        c,
        401,
        'TIMESTAMP_EXPIRED',
        'Request timestamp is outside the allowed clock skew window.',
      ),
    };
  }

  const actualBodyHash = await sha256HexBytes(rawBodyBytes);
  if (!timingSafeEqualHex(actualBodyHash, bodyShaHeader)) {
    return {
      response: errorJson(
        c,
        401,
        'BODY_HASH_MISMATCH',
        'Request body SHA-256 hash does not match X-Body-SHA256.',
      ),
    };
  }

  const m4Repo = new M4Repository(c.env.DB);
  const station = await m4Repo.getStationById(stationId);
  if (!station || station.status !== 'ACTIVE') {
    return {
      response: errorJson(
        c,
        401,
        'STATION_UNAUTHORIZED',
        'Station is unknown or revoked.',
      ),
    };
  }

  if (station.credential_id !== credentialId) {
    return {
      response: errorJson(
        c,
        401,
        'CREDENTIAL_INVALID',
        'Station credential ID is invalid or rotated.',
      ),
    };
  }

  let plainSecret: string;
  try {
    plainSecret = await decryptStationSecret(station.credential_ciphertext, masterKey);
  } catch {
    return {
      response: errorJson(c, 500, 'CREDENTIAL_DECRYPT_FAILED', 'Unable to verify station credential.'),
    };
  }

  const validSig = await verifyStationSignature({
    method: c.req.method,
    path: c.req.path,
    timestamp,
    nonce,
    bodySha256: actualBodyHash,
    signatureHex: signature,
    secret: plainSecret,
  });

  if (!validSig) {
    return {
      response: errorJson(c, 401, 'INVALID_SIGNATURE', 'HMAC-SHA256 request signature invalid.'),
    };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const nonceExpiry = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
  const freshNonce = await m4Repo.recordNonceIfUnused(station.id, nonce, nonceExpiry, nowIso);
  if (!freshNonce) {
    return {
      response: errorJson(c, 401, 'REPLAYED_NONCE', 'Request nonce has already been used.'),
    };
  }

  await m4Repo.touchStationSeen(station.id, nowIso);
  return { station };
}

async function verifyLeaseHeader(
  c: Context<AppEnv>,
  job: PrintJobRow,
  station: StationRow,
  nowIso: string,
): Promise<Response | null> {
  if (job.station_id !== station.id || job.shop_id !== station.shop_id) {
    return errorJson(c, 403, 'JOB_ACCESS_DENIED', 'Job is not assigned to this station.');
  }
  const leaseToken = c.req.header('x-lease-token')?.trim();
  if (!leaseToken || !job.lease_token_hash) {
    return errorJson(c, 403, 'MISSING_LEASE_TOKEN', 'Valid X-Lease-Token header is required.');
  }
  const leaseHash = await sha256HexText(leaseToken);
  if (!timingSafeEqualHex(leaseHash, job.lease_token_hash)) {
    return errorJson(c, 403, 'INVALID_LEASE_TOKEN', 'Lease token does not match this job.');
  }
  if (!job.lease_expires_at || Date.parse(job.lease_expires_at) <= Date.parse(nowIso)) {
    return errorJson(c, 409, 'LEASE_EXPIRED', 'Job lease has expired; reconciliation required.');
  }
  return null;
}

export const agentRoute = new Hono<AppEnv>();

agentRoute.use(
  '*',
  createRateLimiter('agent_bridge', {
    limitEnvKey: 'AGENT_RATE_LIMIT_MAX_REQUESTS',
    defaultMax: 240,
  }),
);

// ---------------------------------------------------------------------------
// Admin Endpoints (local/internal key ONLY — never anonymous)
// ---------------------------------------------------------------------------

agentRoute.post('/admin/stations', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  const masterKey = getMasterKey(c);
  if (!masterKey) return errorJson(c, 503, 'MASTER_KEY_MISSING', 'Master encryption key missing.');
  if (!(await verifyAdminKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }

  const parsed = enrollStationSchema.safeParse(body);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
  }

  const baseRepo = new PrintFlowRepository(c.env.DB);
  const m4Repo = new M4Repository(c.env.DB);
  const shop = await baseRepo.findActiveShop(parsed.data.shopId);
  if (!shop) return errorJson(c, 404, 'SHOP_NOT_FOUND', 'Active shop not found.');

  const stationId = generateId('stn');
  const credentialId = generateId('cred');
  const rawSecret = generateStationSecret();
  const credentialHash = await sha256HexText(rawSecret);
  const credentialCiphertext = await encryptStationSecret(rawSecret, masterKey);
  const nowIso = new Date().toISOString();

  await m4Repo.createStation({
    id: stationId,
    shopId: shop.id,
    name: parsed.data.name,
    credentialId,
    credentialHash,
    credentialCiphertext,
    nowIso,
  });

  await baseRepo.appendAuditLog({
    shopId: shop.id,
    actorType: 'OPERATOR',
    eventType: 'station.enrolled',
    resourceType: 'station',
    resourceId: stationId,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
    metadata: { credentialId, name: parsed.data.name },
  });

  // Raw secret is returned ONCE on enrollment and never retrievable again.
  return c.json(
    {
      station: {
        stationId,
        shopId: shop.id,
        name: parsed.data.name,
        credentialId,
        status: 'ACTIVE',
        enrolledAt: nowIso,
      },
      credentialSecret: rawSecret,
      notice: 'Store this secret in Windows Credential Manager immediately; it will not be shown again.',
      requestId: c.get('requestId'),
    },
    201,
  );
});

agentRoute.post('/admin/stations/:id/rotate', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  const masterKey = getMasterKey(c);
  if (!masterKey) return errorJson(c, 503, 'MASTER_KEY_MISSING', 'Master encryption key missing.');
  if (!(await verifyAdminKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }

  const m4Repo = new M4Repository(c.env.DB);
  const station = await m4Repo.getStationById(c.req.param('id'));
  if (!station) return errorJson(c, 404, 'STATION_NOT_FOUND', 'Station not found.');
  if (station.status !== 'ACTIVE') {
    return errorJson(c, 409, 'STATION_REVOKED', 'Cannot rotate credentials for a revoked station.');
  }

  const newCredentialId = generateId('cred');
  const newSecret = generateStationSecret();
  const ok = await m4Repo.rotateStationCredential({
    stationId: station.id,
    credentialId: newCredentialId,
    credentialHash: await sha256HexText(newSecret),
    credentialCiphertext: await encryptStationSecret(newSecret, masterKey),
    nowIso: new Date().toISOString(),
  });
  if (!ok) return errorJson(c, 409, 'ROTATE_FAILED', 'Credential rotation failed.');

  return c.json({
    stationId: station.id,
    credentialId: newCredentialId,
    credentialSecret: newSecret,
    notice: 'Previous credential is invalidated immediately.',
    requestId: c.get('requestId'),
  });
});

agentRoute.post('/admin/stations/:id/revoke', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyAdminKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }

  const m4Repo = new M4Repository(c.env.DB);
  const nowIso = new Date().toISOString();
  const ok = await m4Repo.revokeStation(c.req.param('id'), nowIso);
  if (!ok) return errorJson(c, 404, 'STATION_NOT_FOUND', 'Active station not found.');

  return c.json({
    stationId: c.req.param('id'),
    status: 'REVOKED',
    revokedAt: nowIso,
    requestId: c.get('requestId'),
  });
});

/**
 * POST /api/v1/admin/orders/:orderId/dispatch
 * Strictly converts a verified PAID order into exactly one QUEUED print job.
 */
agentRoute.post('/admin/orders/:orderId/dispatch', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyAdminKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }

  const parsed = dispatchOrderSchema.safeParse(body);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
  }

  const orderId = c.req.param('orderId');
  const m3Repo = new M3Repository(c.env.DB);
  const m4Repo = new M4Repository(c.env.DB);

  const order = await m3Repo.getOrderById(orderId);
  if (!order) return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');

  const station = await m4Repo.getStationById(parsed.data.stationId);
  if (!station || station.status !== 'ACTIVE') {
    return errorJson(c, 404, 'STATION_NOT_FOUND', 'Active target station not found.');
  }
  if (station.shop_id !== order.shop_id) {
    return errorJson(c, 403, 'SHOP_MISMATCH', 'Station does not belong to the order shop.');
  }

  const existing = await m4Repo.getJobByOrderId(orderId);
  if (existing) {
    return c.json({
      job: serializeJob(existing),
      idempotentReplay: true,
      requestId: c.get('requestId'),
    });
  }

  if (order.status !== 'PAID') {
    return errorJson(
      c,
      409,
      'ORDER_NOT_PAID',
      `Only PAID orders can be dispatched (current status: '${order.status}').`,
    );
  }

  const verifiedPayment = await m4Repo.orderHasVerifiedPayment(order.id);
  if (!verifiedPayment) {
    return errorJson(
      c,
      409,
      'PAYMENT_NOT_VERIFIED',
      'Order has no verified processed payment.succeeded webhook event.',
    );
  }

  const doc = await m3Repo.getDocumentById(order.document_id);
  if (!doc || doc.status === 'DELETED') {
    return errorJson(c, 409, 'DOCUMENT_DELETED', 'Order document is deleted or missing.');
  }
  if (doc.sha256_hex && doc.sha256_hex.toLowerCase() !== order.document_sha256.toLowerCase()) {
    return errorJson(c, 409, 'DOCUMENT_HASH_MISMATCH', 'Document hash no longer matches order snapshot.');
  }

  const proc = await m3Repo.getDocumentProcessing(doc.id);
  if (!proc || proc.status !== 'VALIDATED') {
    return errorJson(c, 409, 'DOCUMENT_NOT_VALIDATED', 'Document processing is not VALIDATED.');
  }

  const snapshot = JSON.parse(order.pricing_snapshot_json) as {
    copies: number;
    colorMode: 'bw' | 'color';
    paperSize: 'A4' | 'A3';
    orientation: 'portrait' | 'landscape';
    duplex: boolean;
  };
  const printSettingsJson = JSON.stringify({
    copies: snapshot.copies,
    colorMode: snapshot.colorMode,
    paperSize: snapshot.paperSize,
    orientation: snapshot.orientation,
    duplex: snapshot.duplex,
  });

  const job = await m4Repo.createPrintJobFromPaidOrder({
    jobId: generateId('pjob'),
    orderId: order.id,
    shopId: order.shop_id,
    stationId: station.id,
    documentId: doc.id,
    documentSha256: order.document_sha256,
    printSettingsJson,
    nowIso: new Date().toISOString(),
  });

  return c.json({ job: serializeJob(job), idempotentReplay: false, requestId: c.get('requestId') }, 201);
});

// ---------------------------------------------------------------------------
// Authenticated Agent Endpoints (HMAC-SHA256 + nonce replay guard)
// ---------------------------------------------------------------------------

agentRoute.post('/agent/poll', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  const m4Repo = new M4Repository(c.env.DB!);
  const now = new Date();
  const nowIso = now.toISOString();

  // Safely quarantine any stale leases before leasing new work.
  await m4Repo.expireStaleLeases(nowIso);

  const leaseTtl = Math.max(
    30,
    Number.parseInt(c.env.LEASE_TTL_SECONDS ?? '', 10) || DEFAULT_LEASE_TTL_SECONDS,
  );
  const leaseToken = generateLeaseToken();
  const leaseTokenHash = await sha256HexText(leaseToken);
  const leaseExpiresAt = new Date(now.getTime() + leaseTtl * 1000).toISOString();

  const leasedJob = await m4Repo.leaseNextQueuedJob({
    stationId: auth.station.id,
    shopId: auth.station.shop_id,
    leaseTokenHash,
    leaseExpiresAt,
    nowIso,
  });

  if (!leasedJob) {
    return c.json({ job: null, requestId: c.get('requestId') });
  }

  return c.json({
    job: serializeJob(leasedJob),
    leaseToken,
    leaseExpiresAt,
    requestId: c.get('requestId'),
  });
});

agentRoute.post('/agent/jobs/:jobId/acknowledge', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  const m4Repo = new M4Repository(c.env.DB!);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');

  const nowIso = new Date().toISOString();
  const leaseErr = await verifyLeaseHeader(c, job, auth.station, nowIso);
  if (leaseErr) return leaseErr;

  if (job.status === 'ACKNOWLEDGED') {
    return c.json({ job: serializeJob(job), idempotentReplay: true, requestId: c.get('requestId') });
  }
  if (job.status !== 'LEASED') {
    return errorJson(c, 409, 'INVALID_STATE', `Cannot acknowledge job in state '${job.status}'.`);
  }

  await m4Repo.transitionJobState({
    jobId: job.id,
    stationId: auth.station.id,
    fromState: 'LEASED',
    toState: 'ACKNOWLEDGED',
    actorType: 'AGENT',
    actorId: auth.station.id,
    nowIso,
  });

  const updated = await m4Repo.getJobById(job.id);
  return c.json({
    job: updated ? serializeJob(updated) : null,
    idempotentReplay: false,
    requestId: c.get('requestId'),
  });
});

agentRoute.post('/agent/jobs/:jobId/heartbeat', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  const m4Repo = new M4Repository(c.env.DB!);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');

  const now = new Date();
  const nowIso = now.toISOString();
  const leaseErr = await verifyLeaseHeader(c, job, auth.station, nowIso);
  if (leaseErr) return leaseErr;

  const leaseTtl = Math.max(
    30,
    Number.parseInt(c.env.LEASE_TTL_SECONDS ?? '', 10) || DEFAULT_LEASE_TTL_SECONDS,
  );
  const nextExpiry = new Date(now.getTime() + leaseTtl * 1000).toISOString();
  const ok = await m4Repo.extendLease(job.id, auth.station.id, nextExpiry, nowIso);
  if (!ok) {
    return errorJson(c, 409, 'LEASE_EXTEND_FAILED', 'Cannot extend expired or terminal job lease.');
  }

  return c.json({ jobId: job.id, leaseExpiresAt: nextExpiry, requestId: c.get('requestId') });
});

agentRoute.post('/agent/jobs/:jobId/progress', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  const parsed = progressSchema.safeParse(body);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
  }

  const m4Repo = new M4Repository(c.env.DB!);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');

  const nowIso = new Date().toISOString();
  const leaseErr = await verifyLeaseHeader(c, job, auth.station, nowIso);
  if (leaseErr) return leaseErr;

  const ok = await m4Repo.transitionJobState({
    jobId: job.id,
    stationId: auth.station.id,
    fromState: job.status,
    toState: parsed.data.status,
    actorType: 'AGENT',
    actorId: auth.station.id,
    nowIso,
    spoolerJobId: parsed.data.spoolerJobId ?? null,
    metadata: parsed.data.metadata,
  });
  if (!ok) {
    return errorJson(
      c,
      409,
      'INVALID_STATE_TRANSITION',
      `Transition ${job.status} -> ${parsed.data.status} is not allowed.`,
    );
  }

  const updated = await m4Repo.getJobById(job.id);
  return c.json({ job: updated ? serializeJob(updated) : null, requestId: c.get('requestId') });
});

agentRoute.post('/agent/jobs/:jobId/complete', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  let body: unknown = {};
  if (rawBytes.byteLength > 0) {
    try {
      body = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
    }
  }
  const parsed = completeSchema.safeParse(body);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
  }

  const m4Repo = new M4Repository(c.env.DB!);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');

  const nowIso = new Date().toISOString();
  const leaseErr = await verifyLeaseHeader(c, job, auth.station, nowIso);
  if (leaseErr) return leaseErr;

  const ok = await m4Repo.transitionJobState({
    jobId: job.id,
    stationId: auth.station.id,
    fromState: job.status,
    toState: 'COMPLETED',
    actorType: 'AGENT',
    actorId: auth.station.id,
    nowIso,
    spoolerJobId: parsed.data.spoolerJobId ?? null,
    metadata: parsed.data.metadata,
    clearLease: true,
  });
  if (!ok) {
    return errorJson(
      c,
      409,
      'INVALID_STATE_TRANSITION',
      `Transition ${job.status} -> COMPLETED is not allowed.`,
    );
  }

  const updated = await m4Repo.getJobById(job.id);
  return c.json({ job: updated ? serializeJob(updated) : null, requestId: c.get('requestId') });
});

agentRoute.post('/agent/jobs/:jobId/fail', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  const parsed = failSchema.safeParse(body);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
  }

  const m4Repo = new M4Repository(c.env.DB!);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');

  const nowIso = new Date().toISOString();
  const leaseErr = await verifyLeaseHeader(c, job, auth.station, nowIso);
  if (leaseErr) return leaseErr;

  const clearLease = parsed.data.status === 'FAILED' || parsed.data.status === 'CANCELLED';
  const ok = await m4Repo.transitionJobState({
    jobId: job.id,
    stationId: auth.station.id,
    fromState: job.status,
    toState: parsed.data.status,
    actorType: 'AGENT',
    actorId: auth.station.id,
    nowIso,
    errorCode: parsed.data.errorCode,
    errorMessage: parsed.data.errorMessage,
    clearLease,
  });
  if (!ok) {
    return errorJson(
      c,
      409,
      'INVALID_STATE_TRANSITION',
      `Transition ${job.status} -> ${parsed.data.status} is not allowed.`,
    );
  }

  const updated = await m4Repo.getJobById(job.id);
  return c.json({ job: updated ? serializeJob(updated) : null, requestId: c.get('requestId') });
});

agentRoute.post('/agent/jobs/:jobId/reconcile', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  const parsed = reconcileSchema.safeParse(body);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
  }

  const m4Repo = new M4Repository(c.env.DB!);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');
  if (job.station_id !== auth.station.id || job.shop_id !== auth.station.shop_id) {
    return errorJson(c, 403, 'JOB_ACCESS_DENIED', 'Job does not belong to this station.');
  }
  if (job.status !== 'UNKNOWN' && job.status !== 'RECONCILIATION_REQUIRED') {
    return errorJson(
      c,
      409,
      'INVALID_STATE',
      `Only UNKNOWN or RECONCILIATION_REQUIRED jobs may be reconciled (current: ${job.status}).`,
    );
  }

  await m4Repo.transitionJobState({
    jobId: job.id,
    stationId: auth.station.id,
    fromState: job.status,
    toState: parsed.data.resolution as PrintJobStatus,
    actorType: 'AGENT',
    actorId: auth.station.id,
    nowIso: new Date().toISOString(),
    metadata: { note: parsed.data.note },
    clearLease: true,
  });

  const updated = await m4Repo.getJobById(job.id);
  return c.json({ job: updated ? serializeJob(updated) : null, requestId: c.get('requestId') });
});

agentRoute.post('/agent/jobs/:jobId/download-token', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  const m4Repo = new M4Repository(c.env.DB!);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');

  const now = new Date();
  const nowIso = now.toISOString();
  const leaseErr = await verifyLeaseHeader(c, job, auth.station, nowIso);
  if (leaseErr) return leaseErr;

  const downloadToken = generateDownloadToken();
  const tokenHash = await sha256HexText(downloadToken);
  const expiresAt = new Date(
    now.getTime() + DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS * 1000,
  ).toISOString();

  await m4Repo.createDownloadToken({
    id: generateId('dwt'),
    jobId: job.id,
    stationId: auth.station.id,
    tokenHash,
    expiresAt,
    nowIso,
  });

  return c.json(
    {
      jobId: job.id,
      downloadToken,
      downloadPath: `/api/v1/agent/jobs/${job.id}/document`,
      expiresAt,
      requestId: c.get('requestId'),
    },
    201,
  );
});

agentRoute.get('/agent/jobs/:jobId/document', async (c) => {
  let storage;
  try {
    storage = resolveDocumentStorage(c.env);
  } catch (err) {
    if (err instanceof StorageError) return errorJson(c, 503, err.code, err.message);
    return errorJson(c, 503, 'STORAGE_UNAVAILABLE', 'Document storage initialization failed.');
  }
  if (!storage) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Private document storage unavailable.');
  }
  const auth = await authenticateAgentRequest(c, new Uint8Array(0));
  if ('response' in auth) return auth.response;

  const m4Repo = new M4Repository(c.env.DB!);
  const m3Repo = new M3Repository(c.env.DB!);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');

  const nowIso = new Date().toISOString();
  const leaseErr = await verifyLeaseHeader(c, job, auth.station, nowIso);
  if (leaseErr) return leaseErr;

  const rawDownloadToken = c.req.header('x-download-token')?.trim();
  if (!rawDownloadToken) {
    return errorJson(c, 401, 'MISSING_DOWNLOAD_TOKEN', 'X-Download-Token header is required.');
  }
  const tokenHash = await sha256HexText(rawDownloadToken);
  const consumed = await m4Repo.consumeDownloadToken(job.id, auth.station.id, tokenHash, nowIso);
  if (!consumed) {
    return errorJson(
      c,
      403,
      'INVALID_OR_USED_DOWNLOAD_TOKEN',
      'Download token is invalid, expired, revoked, or already used.',
    );
  }

  const doc = await m3Repo.getDocumentById(job.document_id);
  if (!doc || doc.status === 'DELETED') {
    return errorJson(c, 410, 'DOCUMENT_DELETED', 'Document is no longer available.');
  }

  let bytes: Uint8Array | null = null;
  try {
    bytes = await storage.getObjectBytes(doc.object_key);
  } catch (err) {
    if (err instanceof StorageError) {
      return errorJson(c, 422, err.code, err.message);
    }
    return errorJson(c, 503, 'STORAGE_READ_FAILED', 'Failed to read document from private storage.');
  }
  if (!bytes) {
    if (storage.backend === 'kv') {
      c.header('Retry-After', '5');
      return errorJson(
        c,
        409,
        'STORAGE_TRANSIENT_MISS',
        'Document staging object is not yet visible in KV or has expired; retry or re-upload.',
      );
    }
    return errorJson(c, 404, 'OBJECT_NOT_FOUND', 'Document object missing from private storage.');
  }

  const maxBytes =
    Number.parseInt(c.env.MAX_UPLOAD_SIZE_BYTES ?? '', 10) || DEFAULT_MAX_DOWNLOAD_BYTES;
  if (bytes.byteLength > maxBytes) {
    return errorJson(c, 413, 'FILE_TOO_LARGE', 'Document exceeds maximum download size.');
  }

  const computedHash = await sha256HexBytes(bytes);
  if (computedHash.toLowerCase() !== job.document_sha256.toLowerCase()) {
    return errorJson(
      c,
      409,
      'DOCUMENT_HASH_MISMATCH',
      'Downloaded bytes do not match immutable order document hash.',
    );
  }

  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Length': String(bytes.byteLength),
      'X-Document-SHA256': computedHash,
      'Cache-Control': 'no-store',
    },
  });
});

// ---------------------------------------------------------------------------
// Authenticated Agent Document Processing Bridge (M6-B)
// ---------------------------------------------------------------------------

agentRoute.post('/agent/documents/claim', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  const m6Repo = new M6Repository(c.env.DB!);
  const now = new Date();
  const nowIso = now.toISOString();
  await m6Repo.reclaimExpiredProcessingLeases(nowIso);

  const leaseTtl = Math.max(
    30,
    Number.parseInt(c.env.LEASE_TTL_SECONDS ?? '', 10) || DEFAULT_LEASE_TTL_SECONDS,
  );
  const leaseToken = generateLeaseToken();
  const leaseTokenHash = await sha256HexText(leaseToken);
  const leaseExpiresAt = new Date(now.getTime() + leaseTtl * 1000).toISOString();

  const claimed = await m6Repo.claimNextProcessingJob({
    stationId: auth.station.id,
    shopId: auth.station.shop_id,
    leaseTokenHash,
    leaseExpiresAt,
    nowIso,
  });

  if (!claimed) {
    return c.json({ job: null, requestId: c.get('requestId') });
  }

  return c.json({
    job: {
      processingJobId: claimed.id,
      documentId: claimed.document_id,
      shopId: claimed.shop_id,
      documentSha256: claimed.document_sha256,
      attemptCount: claimed.attempt_count,
      leaseExpiresAt: claimed.lease_expires_at,
    },
    leaseToken,
    downloadPath: `/api/v1/agent/documents/${claimed.document_id}/download`,
    requestId: c.get('requestId'),
  });
});

agentRoute.get('/agent/documents/:id/download', async (c) => {
  let storage;
  try {
    storage = resolveDocumentStorage(c.env);
  } catch (err) {
    if (err instanceof StorageError) return errorJson(c, 503, err.code, err.message);
    return errorJson(c, 503, 'STORAGE_UNAVAILABLE', 'Document storage initialization failed.');
  }
  if (!storage) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Private document storage unavailable.');
  }
  const auth = await authenticateAgentRequest(c, new Uint8Array(0));
  if ('response' in auth) return auth.response;

  const documentId = c.req.param('id');
  const m6Repo = new M6Repository(c.env.DB!);
  const m3Repo = new M3Repository(c.env.DB!);
  const procJob = await m6Repo.getProcessingJobByDocumentId(documentId);
  if (!procJob) return errorJson(c, 404, 'PROCESSING_JOB_NOT_FOUND', 'Processing job not found.');

  const nowIso = new Date().toISOString();
  if (
    procJob.shop_id !== auth.station.shop_id ||
    procJob.claimed_by_station_id !== auth.station.id ||
    procJob.status !== 'LEASED'
  ) {
    return errorJson(c, 403, 'PROCESSING_LEASE_DENIED', 'Document is not leased by this station.');
  }

  const leaseToken = c.req.header('x-lease-token')?.trim();
  if (!leaseToken || !procJob.lease_token_hash) {
    return errorJson(c, 403, 'MISSING_LEASE_TOKEN', 'Valid X-Lease-Token header is required.');
  }
  const leaseHash = await sha256HexText(leaseToken);
  if (!timingSafeEqualHex(leaseHash, procJob.lease_token_hash)) {
    return errorJson(c, 403, 'INVALID_LEASE_TOKEN', 'Lease token mismatch.');
  }
  if (!procJob.lease_expires_at || Date.parse(procJob.lease_expires_at) <= Date.parse(nowIso)) {
    return errorJson(c, 409, 'LEASE_EXPIRED', 'Processing lease has expired.');
  }

  const doc = await m3Repo.getDocumentById(documentId);
  if (!doc || doc.status === 'DELETED') {
    return errorJson(c, 410, 'DOCUMENT_DELETED', 'Document is no longer available.');
  }

  let bytes: Uint8Array | null = null;
  try {
    bytes = await storage.getObjectBytes(doc.object_key);
  } catch (err) {
    if (err instanceof StorageError) {
      return errorJson(c, 422, err.code, err.message);
    }
    return errorJson(c, 503, 'STORAGE_READ_FAILED', 'Failed to read document from private storage.');
  }
  if (!bytes) {
    if (storage.backend === 'kv') {
      c.header('Retry-After', '5');
      return errorJson(
        c,
        409,
        'STORAGE_TRANSIENT_MISS',
        'Document staging object is not yet visible in KV; retry on next poll cycle.',
      );
    }
    return errorJson(c, 404, 'OBJECT_NOT_FOUND', 'Document object missing from private storage.');
  }

  const computedHash = await sha256HexBytes(bytes);
  if (computedHash.toLowerCase() !== procJob.document_sha256.toLowerCase()) {
    return errorJson(c, 409, 'DOCUMENT_HASH_MISMATCH', 'Stored document hash mismatch.');
  }

  return new Response(bytes, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Length': String(bytes.byteLength),
      'X-Document-SHA256': computedHash,
      'Cache-Control': 'no-store',
    },
  });
});

agentRoute.post('/agent/documents/:id/result', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  const parsed = docProcessResultSchema.safeParse(body);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', parsed.error.issues.map((i) => i.message).join('; '));
  }

  const documentId = c.req.param('id');
  const m6Repo = new M6Repository(c.env.DB!);
  const m3Repo = new M3Repository(c.env.DB!);
  const procJob = await m6Repo.getProcessingJobByDocumentId(documentId);
  if (!procJob || procJob.id !== parsed.data.processingJobId) {
    return errorJson(c, 404, 'PROCESSING_JOB_NOT_FOUND', 'Processing job not found.');
  }

  const nowIso = new Date().toISOString();
  if (
    procJob.shop_id !== auth.station.shop_id ||
    procJob.claimed_by_station_id !== auth.station.id
  ) {
    return errorJson(c, 403, 'PROCESSING_LEASE_DENIED', 'Processing job not owned by this station.');
  }
  if (procJob.status !== 'LEASED') {
    return errorJson(c, 409, 'INVALID_STATE', `Processing job already in state '${procJob.status}'.`);
  }

  const leaseToken = c.req.header('x-lease-token')?.trim();
  if (!leaseToken || !procJob.lease_token_hash) {
    return errorJson(c, 403, 'MISSING_LEASE_TOKEN', 'Valid X-Lease-Token header is required.');
  }
  const leaseHash = await sha256HexText(leaseToken);
  if (!timingSafeEqualHex(leaseHash, procJob.lease_token_hash)) {
    return errorJson(c, 403, 'INVALID_LEASE_TOKEN', 'Lease token mismatch.');
  }
  if (!procJob.lease_expires_at || Date.parse(procJob.lease_expires_at) <= Date.parse(nowIso)) {
    return errorJson(c, 409, 'LEASE_EXPIRED', 'Processing lease has expired.');
  }
  if (parsed.data.documentSha256.toLowerCase() !== procJob.document_sha256.toLowerCase()) {
    return errorJson(c, 409, 'SHA256_MISMATCH', 'Reported SHA-256 does not match uploaded document.');
  }
  if (parsed.data.status === 'VALIDATED' && (!parsed.data.pageCount || parsed.data.pageCount < 1)) {
    return errorJson(c, 400, 'MISSING_PAGE_COUNT', 'VALIDATED results require a positive pageCount.');
  }

  const resultHash = await sha256HexBytes(rawBytes);
  const jobTargetStatus =
    parsed.data.status === 'VALIDATED'
      ? 'VALIDATED'
      : parsed.data.status === 'REJECTED'
        ? 'REJECTED'
        : 'FAILED';

  const completed = await m6Repo.completeProcessingJob({
    jobId: procJob.id,
    stationId: auth.station.id,
    status: jobTargetStatus,
    resultHash,
    errorCode: parsed.data.errorCode ?? null,
    errorMessage: parsed.data.errorMessage ?? null,
    nowIso,
  });
  if (!completed) {
    return errorJson(c, 409, 'RESULT_CONFLICT', 'Processing job result already recorded.');
  }

  const saved = await m3Repo.upsertDocumentProcessing({
    documentId,
    shopId: procJob.shop_id,
    documentSha256: parsed.data.documentSha256.toLowerCase(),
    status: parsed.data.status,
    processorName: parsed.data.processorName,
    pageCount: parsed.data.status === 'VALIDATED' ? (parsed.data.pageCount ?? null) : null,
    pageDimensionsJson: JSON.stringify(parsed.data.pageDimensions),
    isEncrypted: parsed.data.isEncrypted,
    errorCode: parsed.data.errorCode ?? null,
    errorMessage: parsed.data.errorMessage ?? null,
    nowIso,
  });

  return c.json({
    processingJobId: procJob.id,
    documentId: saved.document_id,
    status: saved.status,
    pageCount: saved.page_count,
    resultHash,
    requestId: c.get('requestId'),
  });
});

agentRoute.get('/admin/jobs/:jobId/events', async (c) => {
  if (!c.env.DB) return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 unavailable.');
  if (!(await verifyAdminKey(c))) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Valid X-Internal-Adapter-Key required.');
  }
  const m4Repo = new M4Repository(c.env.DB);
  const job = await m4Repo.getJobById(c.req.param('jobId'));
  if (!job) return errorJson(c, 404, 'JOB_NOT_FOUND', 'Print job not found.');
  const events = await m4Repo.getJobEvents(job.id);
  return c.json({ job: serializeJob(job), events, requestId: c.get('requestId') });
});

// ---------------------------------------------------------------------------
// M7.2.1 Authenticated Locker Command Bridge (reuses M4 HMAC station auth)
// ---------------------------------------------------------------------------

agentRoute.post('/agent/lockers/poll', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  const cmdRepo = new LockerCommandRepository(c.env.DB!);
  const now = new Date();
  const nowIso = now.toISOString();
  await cmdRepo.expireStaleCommands(nowIso);

  const leaseTtl = Math.max(
    30,
    Number.parseInt(c.env.LEASE_TTL_SECONDS ?? '', 10) || DEFAULT_LEASE_TTL_SECONDS,
  );
  const leaseToken = generateLeaseToken();
  const leaseTokenHash = await sha256HexText(leaseToken);
  const leaseExpiresAt = new Date(now.getTime() + leaseTtl * 1000).toISOString();

  const cmd = await cmdRepo.leaseNextCommand({
    shopId: auth.station.shop_id,
    stationId: auth.station.id,
    leaseTokenHash,
    leaseExpiresAt,
    nowIso,
  });

  if (!cmd) {
    return c.json({ command: null, requestId: c.get('requestId') });
  }

  return c.json({
    command: {
      commandId: cmd.id,
      shopId: cmd.shop_id,
      lockerBankId: cmd.locker_bank_id,
      compartmentId: cmd.compartment_id,
      orderId: cmd.order_id,
      collectionSessionId: cmd.collection_session_id,
      commandType: cmd.command_type,
      status: cmd.status,
      attemptCount: cmd.attempt_count,
      leaseExpiresAt: cmd.lease_expires_at,
      expiresAt: cmd.expires_at,
    },
    leaseToken,
    requestId: c.get('requestId'),
  });
});

agentRoute.post('/agent/lockers/commands/:commandId/acknowledge', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  const cmdRepo = new LockerCommandRepository(c.env.DB!);
  const cmd = await cmdRepo.getById(c.req.param('commandId'));
  if (!cmd) return errorJson(c, 404, 'COMMAND_NOT_FOUND', 'Locker command not found.');
  if (cmd.shop_id !== auth.station.shop_id || cmd.claimed_by_station_id !== auth.station.id) {
    return errorJson(c, 403, 'COMMAND_LEASE_DENIED', 'Command not owned by this station.');
  }
  const ok = await cmdRepo.acknowledgeCommand(cmd.id, auth.station.id, new Date().toISOString());
  if (!ok) return errorJson(c, 409, 'INVALID_STATE', `Command cannot be acknowledged from '${cmd.status}'.`);
  return c.json({ commandId: cmd.id, status: 'ACKNOWLEDGED', requestId: c.get('requestId') });
});

agentRoute.post('/agent/lockers/commands/:commandId/complete', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  const cmdRepo = new LockerCommandRepository(c.env.DB!);
  const colRepo = new CollectionRepository(c.env.DB!);
  const cmd = await cmdRepo.getById(c.req.param('commandId'));
  if (!cmd) return errorJson(c, 404, 'COMMAND_NOT_FOUND', 'Locker command not found.');
  if (cmd.shop_id !== auth.station.shop_id || cmd.claimed_by_station_id !== auth.station.id) {
    return errorJson(c, 403, 'COMMAND_LEASE_DENIED', 'Command not owned by this station.');
  }
  const nowIso = new Date().toISOString();
  const ok = await cmdRepo.completeCommand({ commandId: cmd.id, stationId: auth.station.id, nowIso });
  if (!ok) return errorJson(c, 409, 'INVALID_STATE', `Command cannot be completed from '${cmd.status}'.`);

  await colRepo.appendEvent({
    compartmentId: cmd.compartment_id,
    shopId: cmd.shop_id,
    orderId: cmd.order_id,
    collectionSessionId: cmd.collection_session_id,
    eventType: `AGENT_${cmd.command_type}_COMPLETED`,
    actorType: 'SIMULATOR',
    actorId: auth.station.id,
    nowIso,
  });

  return c.json({ commandId: cmd.id, status: 'COMPLETED', requestId: c.get('requestId') });
});

agentRoute.post('/agent/lockers/commands/:commandId/fail', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  let body: unknown = {};
  try {
    body = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    body = {};
  }
  const parsed = z
    .object({
      status: z.enum(['FAILED', 'UNKNOWN', 'RECONCILIATION_REQUIRED']).default('UNKNOWN'),
      errorCode: z.string().trim().min(1).max(64).default('LOCKER_ERROR'),
      errorMessage: z.string().trim().min(1).max(500).default('Simulated locker command failed.'),
    })
    .safeParse(body);
  if (!parsed.success) return errorJson(c, 400, 'VALIDATION_ERROR', 'Invalid fail payload.');

  const cmdRepo = new LockerCommandRepository(c.env.DB!);
  const cmd = await cmdRepo.getById(c.req.param('commandId'));
  if (!cmd) return errorJson(c, 404, 'COMMAND_NOT_FOUND', 'Locker command not found.');
  if (cmd.shop_id !== auth.station.shop_id || cmd.claimed_by_station_id !== auth.station.id) {
    return errorJson(c, 403, 'COMMAND_LEASE_DENIED', 'Command not owned by this station.');
  }
  const ok = await cmdRepo.failCommand({
    commandId: cmd.id,
    stationId: auth.station.id,
    targetStatus: parsed.data.status,
    resultCode: parsed.data.errorCode,
    resultMessage: parsed.data.errorMessage,
    nowIso: new Date().toISOString(),
  });
  if (!ok) return errorJson(c, 409, 'INVALID_STATE', `Command cannot fail from '${cmd.status}'.`);
  return c.json({ commandId: cmd.id, status: parsed.data.status, requestId: c.get('requestId') });
});

agentRoute.post('/agent/lockers/door-event', async (c) => {
  const rawBytes = new Uint8Array(await c.req.arrayBuffer());
  const auth = await authenticateAgentRequest(c, rawBytes);
  if ('response' in auth) return auth.response;

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }
  const parsed = z
    .object({
      compartmentId: z.string().trim().min(2).max(64),
      eventType: z.enum(['OPEN', 'CLOSE', 'TIMEOUT', 'SENSOR_FAULT']),
    })
    .safeParse(body);
  if (!parsed.success) return errorJson(c, 400, 'VALIDATION_ERROR', 'Invalid door event payload.');

  const colRepo = new CollectionRepository(c.env.DB!);
  const comp = await colRepo.getCompartment(parsed.data.compartmentId);
  if (!comp) return errorJson(c, 404, 'COMPARTMENT_NOT_FOUND', 'Compartment not found.');
  if (comp.shop_id !== auth.station.shop_id) {
    return errorJson(c, 403, 'SHOP_MISMATCH', 'Compartment belongs to another shop.');
  }

  const updated = await colRepo.recordDoorEvent({
    compartmentId: comp.id,
    eventType: parsed.data.eventType,
    nowIso: new Date().toISOString(),
    actorType: 'SIMULATOR',
    actorId: auth.station.id,
  });
  return c.json({ compartment: updated, requestId: c.get('requestId') });
});
