import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { M6Repository } from '../database/m6Repository';
import {
  PrintFlowRepository,
  type UploadSessionRow,
} from '../database/repository';
import { createRateLimiter } from '../middleware/rateLimit';
import {
  buildPrivateObjectKey,
  extractBearerToken,
  generateId,
  generateUploadToken,
  sanitizeDisplayName,
  sha256HexBytes,
  sha256HexText,
  timingSafeEqualHex,
} from '../security/crypto';
import {
  ALLOWED_UPLOAD_MIME_TYPES,
  type AllowedUploadMimeType,
  verifyFileSignature,
} from '../security/fileSignatures';
import {
  type DocumentStorageAdapter,
  StorageError,
} from '../storage/adapter';
import { getKvStagingTtlSeconds, resolveDocumentStorage } from '../storage/factory';
import { StorageQuotaRepository } from '../storage/quota';
import type { ApiErrorResponse, AppEnv } from '../types';

const DEFAULT_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const DEFAULT_KV_MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const DEFAULT_DAILY_KV_WRITE_LIMIT = 800;
const DEFAULT_SESSION_TTL_SECONDS = 900;
const DEFAULT_RETENTION_HOURS = 24;

const createSessionSchema = z.object({
  shopId: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'Invalid shop identifier format.'),
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.enum(ALLOWED_UPLOAD_MIME_TYPES),
  expectedSizeBytes: z.number().int().positive(),
});

function errorJson(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 429 | 500 | 503,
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

function getMaxUploadBytes(c: Context<AppEnv>): number {
  const parsed = Number.parseInt(c.env.MAX_UPLOAD_SIZE_BYTES ?? '', 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return c.env.DOCUMENTS_KV ? DEFAULT_KV_MAX_UPLOAD_BYTES : DEFAULT_MAX_UPLOAD_BYTES;
}

function getDailyKvWriteLimit(c: Context<AppEnv>): number {
  const parsed = Number.parseInt(c.env.DAILY_KV_WRITE_LIMIT ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_DAILY_KV_WRITE_LIMIT;
}

function getSessionTtlSeconds(c: Context<AppEnv>): number {
  const parsed = Number.parseInt(c.env.UPLOAD_SESSION_TTL_SECONDS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_TTL_SECONDS;
}

function getRetentionHours(c: Context<AppEnv>): number {
  const parsed = Number.parseInt(c.env.DOCUMENT_RETENTION_HOURS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RETENTION_HOURS;
}

function requireBindings(c: Context<AppEnv>): {
  repo: PrintFlowRepository;
  storage: DocumentStorageAdapter;
  quotaRepo: StorageQuotaRepository;
} | { errorResponse: Response } {
  if (!c.env.DB) {
    return {
      errorResponse: errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 database binding is not configured.'),
    };
  }
  try {
    const storage = resolveDocumentStorage(c.env);
    if (!storage) {
      return {
        errorResponse: errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Document storage binding (KV or R2) is not configured.'),
      };
    }
    return {
      repo: new PrintFlowRepository(c.env.DB),
      storage,
      quotaRepo: new StorageQuotaRepository(c.env.DB),
    };
  } catch (err) {
    if (err instanceof StorageError) {
      return {
        errorResponse: errorJson(c, 503, err.code, err.message),
      };
    }
    return {
      errorResponse: errorJson(c, 503, 'STORAGE_UNAVAILABLE', 'Document storage initialization failed.'),
    };
  }
}

function serializeSession(session: UploadSessionRow) {
  return {
    sessionId: session.id,
    documentId: session.document_id,
    shopId: session.shop_id,
    status: session.status,
    displayName: session.display_name,
    expectedMimeType: session.expected_mime_type,
    expectedSizeBytes: session.expected_size_bytes,
    actualSizeBytes: session.actual_size_bytes,
    detectedMimeType: session.detected_mime_type,
    sha256: session.sha256_hex,
    expiresAt: session.expires_at,
    uploadedAt: session.uploaded_at,
    completedAt: session.completed_at,
    preflightAt: session.preflight_at,
    deletedAt: session.deleted_at,
    rejectionCode: session.rejection_code,
    rejectionMessage: session.rejection_message,
    createdAt: session.created_at,
    updatedAt: session.updated_at,
  };
}

function isExpired(expiresAtIso: string, nowIso: string): boolean {
  return Date.parse(expiresAtIso) <= Date.parse(nowIso);
}

async function authorizeSession(
  c: Context<AppEnv>,
  repo: PrintFlowRepository,
  sessionId: string,
  action: string,
): Promise<{ session: UploadSessionRow } | { response: Response }> {
  const token = extractBearerToken(c.req.header('authorization'));
  if (!token) {
    return {
      response: errorJson(
        c,
        401,
        'UNAUTHORIZED',
        'Missing or malformed Bearer upload token.',
      ),
    };
  }

  const session = await repo.getUploadSession(sessionId);
  if (!session) {
    return {
      response: errorJson(c, 404, 'SESSION_NOT_FOUND', 'Upload session not found.'),
    };
  }

  const presentedHash = await sha256HexText(token);
  if (!timingSafeEqualHex(presentedHash, session.token_hash)) {
    await repo.appendAuditLog({
      shopId: session.shop_id,
      actorType: 'STUDENT',
      eventType: `upload_session.${action}`,
      resourceType: 'upload_session',
      resourceId: session.id,
      requestId: c.get('requestId'),
      outcome: 'DENIED',
      metadata: { reason: 'invalid_token' },
    });
    return {
      response: errorJson(c, 403, 'FORBIDDEN', 'Invalid upload authorization token.'),
    };
  }

  const claimedShopHeader = c.req.header('x-shop-id')?.trim();
  if (claimedShopHeader) {
    const shop = await repo.findActiveShop(claimedShopHeader);
    if (!shop || shop.id !== session.shop_id) {
      await repo.appendAuditLog({
        shopId: session.shop_id,
        actorType: 'STUDENT',
        eventType: `upload_session.${action}`,
        resourceType: 'upload_session',
        resourceId: session.id,
        requestId: c.get('requestId'),
        outcome: 'DENIED',
        metadata: { reason: 'shop_mismatch' },
      });
      return {
        response: errorJson(
          c,
          403,
          'SHOP_MISMATCH',
          'Upload session does not belong to the requested shop.',
        ),
      };
    }
  }

  return { session };
}

export const uploadSessionsRoute = new Hono<AppEnv>();

uploadSessionsRoute.use('*', createRateLimiter('upload_sessions'));

/**
 * POST /api/v1/upload-sessions
 * Creates a shop-scoped upload session and returns a single-use bearer token ONCE.
 * Upload architecture: Worker-mediated PUT to `/api/v1/upload-sessions/:id/upload`
 * (zero remote S3 credentials required; works 100% locally with R2 emulation).
 */
uploadSessionsRoute.post('/', async (c) => {
  const deps = requireBindings(c);
  if ('errorResponse' in deps) return deps.errorResponse;

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }

  const parsed = createSessionSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errorJson(
      c,
      400,
      'VALIDATION_ERROR',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }

  const maxUploadBytes = getMaxUploadBytes(c);
  if (parsed.data.expectedSizeBytes > maxUploadBytes) {
    return errorJson(
      c,
      413,
      'FILE_TOO_LARGE',
      `File size exceeds maximum limit of ${maxUploadBytes} bytes.`,
    );
  }

  const shop = await deps.repo.findActiveShop(parsed.data.shopId);
  if (!shop) {
    return errorJson(c, 404, 'SHOP_NOT_FOUND', 'Active print shop not found.');
  }

  const sessionId = generateId('upl');
  const documentId = generateId('doc');
  const rawToken = generateUploadToken();
  const tokenHash = await sha256HexText(rawToken);
  const objectKey = buildPrivateObjectKey(shop.id, documentId);
  const displayName = sanitizeDisplayName(parsed.data.fileName);

  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + getSessionTtlSeconds(c) * 1000).toISOString();
  const retentionExpiresAt = new Date(
    now.getTime() + getRetentionHours(c) * 3600 * 1000,
  ).toISOString();

  await deps.repo.createUploadSession({
    sessionId,
    documentId,
    shopId: shop.id,
    tokenHash,
    expectedSizeBytes: parsed.data.expectedSizeBytes,
    expectedMimeType: parsed.data.mimeType,
    displayName,
    objectKey,
    expiresAt,
    retentionExpiresAt,
    nowIso,
  });

  await deps.repo.appendAuditLog({
    shopId: shop.id,
    actorType: 'STUDENT',
    eventType: 'upload_session.created',
    resourceType: 'upload_session',
    resourceId: sessionId,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
    metadata: {
      documentId,
      expectedMimeType: parsed.data.mimeType,
      expectedSizeBytes: parsed.data.expectedSizeBytes,
    },
  });

  return c.json(
    {
      sessionId,
      documentId,
      shopId: shop.id,
      status: 'CREATED',
      uploadMethod: 'PUT',
      uploadPath: `/api/v1/upload-sessions/${sessionId}/upload`,
      uploadToken: rawToken,
      expiresAt,
      maxUploadBytes,
      requestId: c.get('requestId'),
    },
    201,
  );
});

/**
 * PUT /api/v1/upload-sessions/:id/upload
 * Worker-mediated private R2 upload enforcing auth, size, and magic-byte signature.
 */
uploadSessionsRoute.put('/:id/upload', async (c) => {
  const deps = requireBindings(c);
  if ('errorResponse' in deps) return deps.errorResponse;

  const sessionId = c.req.param('id');
  const auth = await authorizeSession(c, deps.repo, sessionId, 'upload');
  if ('response' in auth) return auth.response;

  const { session } = auth;
  const nowIso = new Date().toISOString();

  if (session.status === 'DELETED') {
    return errorJson(c, 410, 'SESSION_DELETED', 'Upload session has been deleted.');
  }
  if (session.status === 'EXPIRED' || isExpired(session.expires_at, nowIso)) {
    if (session.status !== 'EXPIRED') {
      await deps.repo.transitionStatus(session.id, session.status, 'EXPIRED', nowIso);
    }
    return errorJson(c, 410, 'SESSION_EXPIRED', 'Upload session has expired.');
  }
  if (session.status !== 'CREATED') {
    return errorJson(
      c,
      409,
      'INVALID_STATE',
      `Cannot upload bytes while session is in state '${session.status}'.`,
    );
  }

  const maxUploadBytes = getMaxUploadBytes(c);
  const contentLengthHeader = c.req.header('content-length');
  if (contentLengthHeader) {
    const declaredLength = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxUploadBytes) {
      return errorJson(c, 413, 'FILE_TOO_LARGE', 'Declared payload exceeds upload size limit.');
    }
  }

  const claimed = await deps.repo.transitionStatus(session.id, 'CREATED', 'UPLOADING', nowIso);
  if (!claimed) {
    return errorJson(c, 409, 'UPLOAD_ALREADY_STARTED', 'Upload already in progress or completed.');
  }

  const buffer = await c.req.arrayBuffer();
  const bytes = new Uint8Array(buffer);

  if (bytes.byteLength === 0) {
    await deps.repo.markSessionRejected(
      session.id,
      session.document_id,
      'EMPTY_FILE',
      'Uploaded file is empty.',
      nowIso,
    );
    return errorJson(c, 400, 'EMPTY_FILE', 'Uploaded file cannot be empty.');
  }

  if (bytes.byteLength > maxUploadBytes) {
    await deps.repo.markSessionRejected(
      session.id,
      session.document_id,
      'FILE_TOO_LARGE',
      `Uploaded file exceeds limit of ${maxUploadBytes} bytes.`,
      nowIso,
    );
    return errorJson(c, 413, 'FILE_TOO_LARGE', 'Uploaded file exceeds maximum allowed size.');
  }

  if (bytes.byteLength !== session.expected_size_bytes) {
    await deps.repo.markSessionRejected(
      session.id,
      session.document_id,
      'SIZE_MISMATCH',
      `Expected ${session.expected_size_bytes} bytes, received ${bytes.byteLength} bytes.`,
      nowIso,
    );
    return errorJson(
      c,
      400,
      'SIZE_MISMATCH',
      `Uploaded size (${bytes.byteLength}) does not match expected size (${session.expected_size_bytes}).`,
    );
  }

  const sigCheck = verifyFileSignature(
    bytes,
    session.expected_mime_type as AllowedUploadMimeType,
  );
  if (!sigCheck.ok || !sigCheck.detectedMimeType) {
    await deps.repo.markSessionRejected(
      session.id,
      session.document_id,
      'UNSUPPORTED_SIGNATURE',
      sigCheck.reason ?? 'File signature mismatch.',
      nowIso,
    );
    await deps.repo.appendAuditLog({
      shopId: session.shop_id,
      actorType: 'STUDENT',
      eventType: 'upload_session.rejected',
      resourceType: 'upload_session',
      resourceId: session.id,
      requestId: c.get('requestId'),
      outcome: 'FAILED',
      metadata: { reason: 'UNSUPPORTED_SIGNATURE', detected: sigCheck.detectedMimeType },
    });
    return errorJson(
      c,
      415,
      'UNSUPPORTED_SIGNATURE',
      sigCheck.reason ?? 'Uploaded file signature does not match an allowed type.',
    );
  }

  const sha256Hex = await sha256HexBytes(bytes);

  if (deps.storage.backend === 'kv') {
    const quota = await deps.quotaRepo.reserveKvWrite(getDailyKvWriteLimit(c));
    if (!quota.allowed) {
      c.header('Retry-After', '3600');
      return errorJson(
        c,
        429,
        'STORAGE_QUOTA_EXHAUSTED',
        `Daily KV staging upload quota (${quota.limit} writes/day) reached. Retry after 00:00 UTC.`,
      );
    }
  }

  try {
    await deps.storage.putObject(session.object_key, bytes, {
      contentType: sigCheck.detectedMimeType,
      sha256Hex,
      shopId: session.shop_id,
      documentId: session.document_id,
      maxBytes: maxUploadBytes,
      ttlSeconds: deps.storage.backend === 'kv' ? getKvStagingTtlSeconds(c.env) : undefined,
    });
  } catch (err) {
    if (err instanceof StorageError) {
      const status =
        err.code === 'QUOTA_EXHAUSTED'
          ? 429
          : err.code === 'FILE_TOO_LARGE'
            ? 413
            : err.code === 'ENCRYPTION_CONFIG_MISSING'
              ? 503
              : 500;
      return errorJson(c, status, err.code, err.message);
    }
    return errorJson(c, 500, 'PERSISTENCE_FAILED', 'Failed to persist uploaded document.');
  }

  await deps.repo.recordUploadedObject(session.id, session.document_id, {
    actualSizeBytes: bytes.byteLength,
    detectedMimeType: sigCheck.detectedMimeType,
    sha256Hex,
    nowIso,
  });

  await deps.repo.appendAuditLog({
    shopId: session.shop_id,
    actorType: 'STUDENT',
    eventType: 'upload_session.uploaded',
    resourceType: 'upload_session',
    resourceId: session.id,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
    metadata: {
      documentId: session.document_id,
      sizeBytes: bytes.byteLength,
      detectedMimeType: sigCheck.detectedMimeType,
      sha256: sha256Hex,
    },
  });

  const updated = await deps.repo.getUploadSession(session.id);
  return c.json({
    session: updated ? serializeSession(updated) : null,
    requestId: c.get('requestId'),
  });
});

/**
 * POST /api/v1/upload-sessions/:id/complete
 * Idempotent upload completion verifying private R2 object existence and size.
 */
uploadSessionsRoute.post('/:id/complete', async (c) => {
  const deps = requireBindings(c);
  if ('errorResponse' in deps) return deps.errorResponse;

  const sessionId = c.req.param('id');
  const auth = await authorizeSession(c, deps.repo, sessionId, 'complete');
  if ('response' in auth) return auth.response;

  const { session } = auth;
  const nowIso = new Date().toISOString();

  if (session.status === 'DELETED') {
    return errorJson(c, 410, 'SESSION_DELETED', 'Upload session has been deleted.');
  }
  if (session.status === 'EXPIRED' || isExpired(session.expires_at, nowIso)) {
    if (session.status !== 'EXPIRED') {
      await deps.repo.transitionStatus(session.id, session.status, 'EXPIRED', nowIso);
    }
    return errorJson(c, 410, 'SESSION_EXPIRED', 'Upload session has expired.');
  }
  if (!['UPLOADED', 'VALIDATING', 'READY'].includes(session.status)) {
    return errorJson(
      c,
      409,
      'INVALID_STATE',
      `Upload cannot be completed from state '${session.status}'.`,
    );
  }

  const head = await deps.storage.headObject(session.object_key);
  let storageConsistency: 'CONFIRMED' | 'PENDING_PROPAGATION' = 'CONFIRMED';
  if (!head) {
    if (
      deps.storage.backend === 'kv' &&
      session.sha256_hex &&
      session.actual_size_bytes === session.expected_size_bytes
    ) {
      // KV eventual consistency: authoritative D1 upload record already confirmed PUT.
      storageConsistency = 'PENDING_PROPAGATION';
    } else {
      return errorJson(c, 409, 'OBJECT_MISSING', 'Uploaded object is missing from private storage.');
    }
  } else if (head.size !== session.expected_size_bytes) {
    return errorJson(
      c,
      409,
      'SIZE_MISMATCH',
      `Stored object size (${head.size}) does not match expected size (${session.expected_size_bytes}).`,
    );
  }

  const alreadyCompleted = session.completed_at !== null;
  await deps.repo.markUploadCompleted(session.id, nowIso);
  const updated = await deps.repo.getUploadSession(session.id);

  if (!alreadyCompleted) {
    await deps.repo.appendAuditLog({
      shopId: session.shop_id,
      actorType: 'STUDENT',
      eventType: 'upload_session.completed',
      resourceType: 'upload_session',
      resourceId: session.id,
      requestId: c.get('requestId'),
      outcome: 'SUCCESS',
    });
  }

  return c.json({
    session: updated ? serializeSession(updated) : null,
    idempotentReplay: alreadyCompleted,
    storageConsistency,
    requestId: c.get('requestId'),
  });
});

/**
 * GET /api/v1/upload-sessions/:id
 * Authenticated upload session status lookup (never exposes raw token hash or file bytes).
 */
uploadSessionsRoute.get('/:id', async (c) => {
  const deps = requireBindings(c);
  if ('errorResponse' in deps) return deps.errorResponse;

  const sessionId = c.req.param('id');
  const auth = await authorizeSession(c, deps.repo, sessionId, 'get');
  if ('response' in auth) return auth.response;

  return c.json({
    session: serializeSession(auth.session),
    requestId: c.get('requestId'),
  });
});

/**
 * POST /api/v1/upload-sessions/:id/preflight
 * Performs upload screening checks ONLY (existence, size, magic-byte signature).
 * Full structural PDF validation and authoritative page counting remain in the
 * isolated M1 Python agent stage.
 */
uploadSessionsRoute.post('/:id/preflight', async (c) => {
  const deps = requireBindings(c);
  if ('errorResponse' in deps) return deps.errorResponse;

  const sessionId = c.req.param('id');
  const auth = await authorizeSession(c, deps.repo, sessionId, 'preflight');
  if ('response' in auth) return auth.response;

  const { session } = auth;
  const nowIso = new Date().toISOString();

  if (session.status === 'DELETED') {
    return errorJson(c, 410, 'SESSION_DELETED', 'Upload session has been deleted.');
  }
  if (session.status === 'EXPIRED' || isExpired(session.expires_at, nowIso)) {
    if (session.status !== 'EXPIRED') {
      await deps.repo.transitionStatus(session.id, session.status, 'EXPIRED', nowIso);
    }
    return errorJson(c, 410, 'SESSION_EXPIRED', 'Upload session has expired.');
  }
  if (session.status === 'READY') {
    return c.json({
      session: serializeSession(session),
      preflight: {
        passed: true,
        screeningOnly: true,
        readyToPrint: false,
        pageCount: null,
        note: 'Upload screening passed. Full PDF/document validation and page counting occur in the isolated Windows agent stage.',
      },
      requestId: c.get('requestId'),
    });
  }
  if (session.status !== 'UPLOADED') {
    return errorJson(
      c,
      409,
      'INVALID_STATE',
      `Preflight requires state 'UPLOADED', found '${session.status}'.`,
    );
  }

  const locked = await deps.repo.transitionStatus(session.id, 'UPLOADED', 'VALIDATING', nowIso);
  if (!locked) {
    return errorJson(c, 409, 'INVALID_STATE', 'Preflight already in progress.');
  }

  const maxUploadBytes = getMaxUploadBytes(c);
  const head = await deps.storage.headObject(session.object_key);
  let rejectionCode: string | null = null;
  let rejectionMessage: string | null = null;
  let detectedMime: string | null = null;
  let actualSize: number | null = head?.size ?? null;

  if (!head) {
    if (
      deps.storage.backend === 'kv' &&
      session.sha256_hex &&
      session.actual_size_bytes === session.expected_size_bytes &&
      session.detected_mime_type
    ) {
      // KV eventual consistency: accept authoritative upload metadata verified during PUT.
      actualSize = session.actual_size_bytes;
      detectedMime = session.detected_mime_type;
    } else {
      rejectionCode = 'OBJECT_MISSING';
      rejectionMessage = 'Uploaded object not found in private storage.';
    }
  } else if (head.size === 0) {
    rejectionCode = 'EMPTY_FILE';
    rejectionMessage = 'Stored object is empty.';
  } else if (head.size > maxUploadBytes) {
    rejectionCode = 'FILE_TOO_LARGE';
    rejectionMessage = `Stored object exceeds maximum allowed size (${maxUploadBytes} bytes).`;
  } else if (head.size !== session.expected_size_bytes) {
    rejectionCode = 'SIZE_MISMATCH';
    rejectionMessage = `Stored object size (${head.size}) does not match expected size (${session.expected_size_bytes}).`;
  } else {
    let bytes: Uint8Array | null = null;
    try {
      bytes = await deps.storage.getObjectBytes(session.object_key);
    } catch (err) {
      if (err instanceof StorageError) {
        rejectionCode = err.code;
        rejectionMessage = err.message;
      } else {
        rejectionCode = 'OBJECT_UNREADABLE';
        rejectionMessage = 'Failed to read stored object bytes for signature screening.';
      }
    }
    if (!rejectionCode && !bytes) {
      rejectionCode = 'OBJECT_UNREADABLE';
      rejectionMessage = 'Failed to read stored object bytes for signature screening.';
    } else if (bytes) {
      actualSize = bytes.byteLength;
      const sig = verifyFileSignature(bytes, session.expected_mime_type as AllowedUploadMimeType);
      detectedMime = sig.detectedMimeType;
      if (!sig.ok) {
        rejectionCode = 'INVALID_SIGNATURE';
        rejectionMessage = sig.reason ?? 'File signature failed screening.';
      }
    }
  }

  const passed = rejectionCode === null;
  const preflightPayload = {
    passed,
    screeningOnly: true,
    readyToPrint: false,
    pageCount: null,
    checkedAt: nowIso,
    actualSizeBytes: actualSize,
    detectedMimeType: detectedMime,
    rejectionCode,
    rejectionMessage,
    note: passed
      ? 'Passed M2 upload screening only. Full structural PDF parsing and page counting require isolated agent validation.'
      : 'Rejected during M2 upload screening.',
  };

  await deps.repo.recordPreflightOutcome(session.id, session.document_id, {
    status: passed ? 'READY' : 'REJECTED',
    detectedMimeType: detectedMime,
    actualSizeBytes: actualSize,
    rejectionCode,
    rejectionMessage,
    preflightResultJson: JSON.stringify(preflightPayload),
    nowIso,
  });

  if (passed && session.sha256_hex) {
    const m6Repo = new M6Repository(c.env.DB!);
    await m6Repo.enqueueDocumentProcessingJob({
      id: generateId('dproc'),
      documentId: session.document_id,
      shopId: session.shop_id,
      documentSha256: session.sha256_hex,
      nowIso,
    });
  }

  await deps.repo.appendAuditLog({
    shopId: session.shop_id,
    actorType: 'SYSTEM',
    eventType: passed ? 'upload_session.preflight_ready' : 'upload_session.preflight_rejected',
    resourceType: 'upload_session',
    resourceId: session.id,
    requestId: c.get('requestId'),
    outcome: passed ? 'SUCCESS' : 'FAILED',
    metadata: { rejectionCode, detectedMimeType: detectedMime },
  });

  const updated = await deps.repo.getUploadSession(session.id);
  return c.json(
    {
      session: updated ? serializeSession(updated) : null,
      preflight: preflightPayload,
      requestId: c.get('requestId'),
    },
    passed ? 200 : 422,
  );
});

/**
 * DELETE /api/v1/upload-sessions/:id
 * Deletes the private R2 object and soft-deletes D1 records (idempotent).
 */
uploadSessionsRoute.delete('/:id', async (c) => {
  const deps = requireBindings(c);
  if ('errorResponse' in deps) return deps.errorResponse;

  const sessionId = c.req.param('id');
  const auth = await authorizeSession(c, deps.repo, sessionId, 'delete');
  if ('response' in auth) return auth.response;

  const { session } = auth;
  const nowIso = new Date().toISOString();

  await deps.storage.deleteObject(session.object_key);
  await deps.repo.markSessionDeleted(session.id, session.document_id, nowIso);

  await deps.repo.appendAuditLog({
    shopId: session.shop_id,
    actorType: 'STUDENT',
    eventType: 'upload_session.deleted',
    resourceType: 'upload_session',
    resourceId: session.id,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
  });

  const updated = await deps.repo.getUploadSession(session.id);
  return c.json({
    session: updated ? serializeSession(updated) : null,
    requestId: c.get('requestId'),
  });
});
