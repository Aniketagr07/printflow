import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  M3Repository,
  type OrderRow,
  type PricingTierRow,
  type PricingVersionRow,
  type QuoteRow,
} from '../database/m3Repository';
import { M4Repository } from '../database/m4Repository';
import { M6Repository } from '../database/m6Repository';
import { PrintFlowRepository } from '../database/repository';
import { createRateLimiter } from '../middleware/rateLimit';
import {
  MockPaymentProvider,
  type MockPaymentScenario,
} from '../payments/provider';
import {
  calculatePrintPrice,
  UnsupportedPricingError,
} from '../pricing/calculator';
import {
  extractBearerToken,
  generateId,
  generateOrderAccessToken,
  sha256HexText,
  timingSafeEqualHex,
} from '../security/crypto';
import {
  ORDER_ACCESS_COOKIE_NAME,
  buildClearOrderAccessCookieHeader,
  buildSetOrderAccessCookieHeader,
  extractCookieValue,
  isAllowedOrigin,
  shouldUseSecureCookie,
} from '../security/orderCookie';
import type { ApiErrorResponse, AppEnv } from '../types';

const DEFAULT_QUOTE_TTL_SECONDS = 600;
const DEFAULT_ORDER_TOKEN_TTL_HOURS = 48;
const mockProvider = new MockPaymentProvider();

async function verifyDocumentUploadToken(
  c: Context<AppEnv>,
  baseRepo: PrintFlowRepository,
  uploadSessionId: string,
): Promise<Response | null> {
  const token = extractBearerToken(c.req.header('authorization'));
  if (!token) {
    return errorJson(c, 401, 'UNAUTHORIZED', 'Bearer upload-session token is required.');
  }
  const session = await baseRepo.getUploadSession(uploadSessionId);
  if (!session) {
    return errorJson(c, 403, 'FORBIDDEN', 'Invalid upload-session authorization.');
  }
  const tokenHash = await sha256HexText(token);
  if (!timingSafeEqualHex(tokenHash, session.token_hash)) {
    return errorJson(c, 403, 'FORBIDDEN', 'Invalid upload-session token.');
  }
  return null;
}

async function verifyOrderAccessToken(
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

  // CSRF protection: mutating cookie-authenticated requests MUST carry an allowed Origin.
  const method = c.req.method.toUpperCase();
  if (viaCookie && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const origin = c.req.header('origin');
    if (!isAllowedOrigin(origin, c.env.CORS_ALLOWED_ORIGINS)) {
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

const processDocumentSchema = z.object({
  status: z.enum(['VALIDATED', 'REJECTED', 'PROCESSING_FAILED']),
  documentSha256: z.string().regex(/^[0-9a-fA-F]{64}$/, 'Must be a 64-char SHA-256 hex digest.'),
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

const createPricingSchema = z.object({
  label: z.string().trim().min(1).max(120),
  currency: z.enum(['INR']).default('INR'),
  tiers: z
    .array(
      z.object({
        paperSize: z.enum(['A4', 'A3']),
        colorMode: z.enum(['bw', 'color']),
        duplex: z.boolean(),
        minPages: z.number().int().min(1),
        maxPages: z.number().int().min(1).nullable(),
        ratePerPageSidePaise: z.number().int().min(0),
      }),
    )
    .min(1),
  serviceFeePaise: z.number().int().min(0).default(0),
  minOrderPaise: z.number().int().min(0).default(0),
  isDemo: z.boolean().default(false),
});

const createQuoteSchema = z.object({
  shopId: z.string().trim().min(2).max(64),
  documentId: z.string().trim().min(2).max(128),
  copies: z.number().int().min(1).max(50).default(1),
  colorMode: z.enum(['bw', 'color']),
  paperSize: z.enum(['A4', 'A3']).default('A4'),
  orientation: z.enum(['portrait', 'landscape']).default('portrait'),
  duplex: z.boolean().default(false),
  // Explicitly note: any client-supplied total/price field is IGNORED by Zod stripping.
});

const createOrderSchema = z.object({
  shopId: z.string().trim().min(2).max(64),
  quoteId: z.string().trim().min(2).max(128),
  idempotencyKey: z.string().trim().min(8).max(128),
});

const createMockPaymentSchema = z.object({
  scenario: z.enum(['SUCCEEDED', 'FAILED', 'PENDING']).default('SUCCEEDED'),
});

const mockWebhookPayloadSchema = z.object({
  eventId: z.string().trim().min(4).max(128),
  eventType: z.enum(['payment.succeeded', 'payment.failed', 'payment.pending']),
  provider: z.literal('mock'),
  isSimulated: z.literal(true),
  providerReference: z.string().trim().min(4).max(128),
  orderId: z.string().trim().min(4).max(128),
  amountPaise: z.number().int().min(0),
  currency: z.string().trim().min(3).max(8),
  occurredAt: z.string().trim().min(1),
});

function errorJson(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 500 | 503,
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

async function verifyInternalAdapterKey(c: Context<AppEnv>): Promise<boolean> {
  const configured = c.env.INTERNAL_PROCESSOR_SECRET;
  const presented = c.req.header('x-internal-adapter-key');
  if (!configured || !presented) return false;
  const expectedHash = await sha256HexText(configured);
  const presentedHash = await sha256HexText(presented);
  return timingSafeEqualHex(expectedHash, presentedHash);
}

function serializePricing(row: PricingVersionRow, tiers: PricingTierRow[]) {
  return {
    id: row.id,
    shopId: row.shop_id,
    versionNumber: row.version_number,
    label: row.label,
    currency: row.currency,
    serviceFeePaise: row.service_fee_paise,
    minOrderPaise: row.min_order_paise,
    isActive: row.is_active === 1,
    isDemo: row.is_demo === 1,
    createdAt: row.created_at,
    tiers: tiers.map((t) => ({
      paperSize: t.paper_size,
      colorMode: t.color_mode,
      duplex: t.duplex === 1,
      minPages: t.min_pages,
      maxPages: t.max_pages,
      ratePerPageSidePaise: t.rate_per_page_side_paise,
    })),
  };
}

function serializeQuote(row: QuoteRow) {
  return {
    quoteId: row.id,
    shopId: row.shop_id,
    documentId: row.document_id,
    documentSha256: row.document_sha256,
    pricingVersionId: row.pricing_version_id,
    verifiedPageCount: row.verified_page_count,
    copies: row.copies,
    colorMode: row.color_mode,
    paperSize: row.paper_size,
    orientation: row.orientation,
    duplex: row.duplex === 1,
    printedPageSides: row.printed_page_sides,
    physicalSheets: row.physical_sheets,
    billableImpressions: row.billable_impressions,
    currency: row.currency,
    totalAmountPaise: row.total_amount_paise,
    itemized: JSON.parse(row.itemized_json),
    status: row.status,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  };
}

function serializeOrder(row: OrderRow) {
  return {
    orderId: row.id,
    shopId: row.shop_id,
    documentId: row.document_id,
    quoteId: row.quote_id,
    idempotencyKey: row.idempotency_key,
    documentSha256: row.document_sha256,
    currency: row.currency,
    totalAmountPaise: row.total_amount_paise,
    pricingSnapshot: JSON.parse(row.pricing_snapshot_json),
    status: row.status,
    paidAt: row.paid_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // Explicitly note: M3 does NOT enqueue or trigger physical printing on PAID.
    printDispatched: false,
  };
}

export const m3Route = new Hono<AppEnv>();

m3Route.use('*', createRateLimiter('m3_api'));

/**
 * POST /api/v1/documents/:id/process
 * Trusted local/internal adapter endpoint ONLY. Never exposed publicly.
 * Stores authoritative validation results produced by M1 Python `PdfValidator`.
 */
m3Route.post('/documents/:id/process', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }
  if (!(await verifyInternalAdapterKey(c))) {
    return errorJson(
      c,
      401,
      'UNAUTHORIZED_PROCESSOR',
      'Valid X-Internal-Adapter-Key header is required for document processing results.',
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }

  const parsed = processDocumentSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errorJson(
      c,
      400,
      'VALIDATION_ERROR',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }

  const docId = c.req.param('id');
  const m3Repo = new M3Repository(c.env.DB);
  const baseRepo = new PrintFlowRepository(c.env.DB);

  const doc = await m3Repo.getDocumentById(docId);
  if (!doc) {
    return errorJson(c, 404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  }
  if (doc.status === 'DELETED') {
    return errorJson(c, 410, 'DOCUMENT_DELETED', 'Document has been deleted.');
  }
  if (
    doc.sha256_hex &&
    doc.sha256_hex.toLowerCase() !== parsed.data.documentSha256.toLowerCase()
  ) {
    return errorJson(
      c,
      409,
      'SHA256_MISMATCH',
      'Processed document hash does not match the uploaded document SHA-256.',
    );
  }
  if (parsed.data.status === 'VALIDATED' && (!parsed.data.pageCount || parsed.data.pageCount < 1)) {
    return errorJson(
      c,
      400,
      'MISSING_PAGE_COUNT',
      'VALIDATED processing results must include a positive authoritative pageCount.',
    );
  }

  const nowIso = new Date().toISOString();
  const proc = await m3Repo.upsertDocumentProcessing({
    documentId: doc.id,
    shopId: doc.shop_id,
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

  await baseRepo.appendAuditLog({
    shopId: doc.shop_id,
    actorType: 'AGENT',
    eventType: 'document.processed',
    resourceType: 'document',
    resourceId: doc.id,
    requestId: c.get('requestId'),
    outcome: proc.status === 'VALIDATED' ? 'SUCCESS' : 'FAILED',
    metadata: {
      status: proc.status,
      pageCount: proc.page_count,
      processorName: proc.processor_name,
    },
  });

  return c.json({
    processing: {
      id: proc.id,
      documentId: proc.document_id,
      shopId: proc.shop_id,
      documentSha256: proc.document_sha256,
      status: proc.status,
      processorName: proc.processor_name,
      pageCount: proc.page_count,
      pageDimensions: JSON.parse(proc.page_dimensions_json),
      isEncrypted: proc.is_encrypted === 1,
      errorCode: proc.error_code,
      errorMessage: proc.error_message,
      processedAt: proc.processed_at,
    },
    requestId: c.get('requestId'),
  });
});

/**
 * GET /api/v1/documents/:id/processing
 * Requires either X-Internal-Adapter-Key or the owning upload session's Bearer token.
 */
m3Route.get('/documents/:id/processing', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  const docId = c.req.param('id');
  const m3Repo = new M3Repository(c.env.DB);
  const baseRepo = new PrintFlowRepository(c.env.DB);

  const doc = await m3Repo.getDocumentById(docId);
  if (!doc) {
    return errorJson(c, 404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
  }

  const isInternal = await verifyInternalAdapterKey(c);
  if (!isInternal) {
    const token = extractBearerToken(c.req.header('authorization'));
    if (!token) {
      return errorJson(c, 401, 'UNAUTHORIZED', 'Authorization required.');
    }
    const session = await baseRepo.getUploadSession(doc.upload_session_id);
    if (!session) {
      return errorJson(c, 403, 'FORBIDDEN', 'Invalid authorization.');
    }
    const tokenHash = await sha256HexText(token);
    if (!timingSafeEqualHex(tokenHash, session.token_hash)) {
      return errorJson(c, 403, 'FORBIDDEN', 'Invalid authorization token.');
    }
  }

  const proc = await m3Repo.getDocumentProcessing(doc.id);
  if (!proc) {
    return errorJson(
      c,
      404,
      'PROCESSING_NOT_FOUND',
      'Document has not been authoritatively processed yet.',
    );
  }

  return c.json({
    processing: {
      id: proc.id,
      documentId: proc.document_id,
      shopId: proc.shop_id,
      documentSha256: proc.document_sha256,
      status: proc.status,
      processorName: proc.processor_name,
      pageCount: proc.page_count,
      pageDimensions: JSON.parse(proc.page_dimensions_json),
      isEncrypted: proc.is_encrypted === 1,
      errorCode: proc.error_code,
      errorMessage: proc.error_message,
      processedAt: proc.processed_at,
    },
    requestId: c.get('requestId'),
  });
});

/**
 * GET /api/v1/shops/:shopId/pricing
 * Returns the active pricing version for a shop (labelled DEMO in local dev).
 */
m3Route.get('/shops/:shopId/pricing', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  const baseRepo = new PrintFlowRepository(c.env.DB);
  const m3Repo = new M3Repository(c.env.DB);

  const shop = await baseRepo.findActiveShop(c.req.param('shopId'));
  if (!shop) {
    return errorJson(c, 404, 'SHOP_NOT_FOUND', 'Active shop not found.');
  }

  const pricing = await m3Repo.getActivePricing(shop.id);
  if (!pricing) {
    return errorJson(c, 404, 'PRICING_NOT_CONFIGURED', 'No active pricing found for this shop.');
  }
  const tiers = await m3Repo.getPricingTiers(pricing.id);

  return c.json({
    shop: { id: shop.id, code: shop.code, name: shop.name, currency: shop.currency },
    pricing: serializePricing(pricing, tiers),
    requestId: c.get('requestId'),
  });
});

/**
 * POST /api/v1/shops/:shopId/pricing
 * Restricted local/admin endpoint creating a new immutable pricing version.
 */
m3Route.post('/shops/:shopId/pricing', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }
  if (!(await verifyInternalAdapterKey(c))) {
    return errorJson(
      c,
      401,
      'UNAUTHORIZED',
      'Valid X-Internal-Adapter-Key header is required to update pricing versions.',
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }

  const parsed = createPricingSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errorJson(
      c,
      400,
      'VALIDATION_ERROR',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }

  const baseRepo = new PrintFlowRepository(c.env.DB);
  const m3Repo = new M3Repository(c.env.DB);
  const shop = await baseRepo.findActiveShop(c.req.param('shopId'));
  if (!shop) {
    return errorJson(c, 404, 'SHOP_NOT_FOUND', 'Active shop not found.');
  }

  const created = await m3Repo.createPricingVersion({
    shopId: shop.id,
    ...parsed.data,
    nowIso: new Date().toISOString(),
  });

  await baseRepo.appendAuditLog({
    shopId: shop.id,
    actorType: 'OPERATOR',
    eventType: 'pricing_version.created',
    resourceType: 'pricing_version',
    resourceId: created.pricing.id,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
    metadata: { versionNumber: created.pricing.version_number, isDemo: created.pricing.is_demo === 1 },
  });

  return c.json(
    { pricing: serializePricing(created.pricing, created.tiers), requestId: c.get('requestId') },
    201,
  );
});

/**
 * POST /api/v1/quotes
 * Computes and stores an immutable server-side quote from an authoritatively
 * VALIDATED document and the shop's active pricing version.
 * Client-supplied totals or page counts are ignored.
 */
m3Route.post('/quotes', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }

  const parsed = createQuoteSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errorJson(
      c,
      400,
      'VALIDATION_ERROR',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }

  const baseRepo = new PrintFlowRepository(c.env.DB);
  const m3Repo = new M3Repository(c.env.DB);

  const shop = await baseRepo.findActiveShop(parsed.data.shopId);
  if (!shop) {
    return errorJson(c, 404, 'SHOP_NOT_FOUND', 'Active shop not found.');
  }

  const doc = await m3Repo.getDocumentById(parsed.data.documentId);
  if (!doc || doc.shop_id !== shop.id) {
    return errorJson(c, 404, 'DOCUMENT_NOT_FOUND', 'Document not found for this shop.');
  }
  const uploadAuthErr = await verifyDocumentUploadToken(c, baseRepo, doc.upload_session_id);
  if (uploadAuthErr) return uploadAuthErr;
  if (doc.status === 'DELETED') {
    return errorJson(c, 410, 'DOCUMENT_DELETED', 'Document has been deleted.');
  }

  const proc = await m3Repo.getDocumentProcessing(doc.id);
  if (!proc || proc.status !== 'VALIDATED' || !proc.page_count) {
    return errorJson(
      c,
      409,
      'DOCUMENT_NOT_VALIDATED',
      'Quotes require an authoritatively VALIDATED document (upload screening alone is insufficient).',
    );
  }

  if (doc.sha256_hex && proc.document_sha256.toLowerCase() !== doc.sha256_hex.toLowerCase()) {
    return errorJson(
      c,
      409,
      'DOCUMENT_HASH_MISMATCH',
      'Validated document hash does not match current stored document record.',
    );
  }

  const pricing = await m3Repo.getActivePricing(shop.id);
  if (!pricing) {
    return errorJson(c, 404, 'PRICING_NOT_CONFIGURED', 'No active pricing found for this shop.');
  }
  const tierRows = await m3Repo.getPricingTiers(pricing.id);

  let calc;
  try {
    calc = calculatePrintPrice(
      {
        id: pricing.id,
        versionNumber: pricing.version_number,
        currency: pricing.currency,
        tiers: tierRows.map((t) => ({
          paperSize: t.paper_size,
          colorMode: t.color_mode,
          duplex: t.duplex === 1,
          minPages: t.min_pages,
          maxPages: t.max_pages,
          ratePerPageSidePaise: t.rate_per_page_side_paise,
        })),
        serviceFeePaise: pricing.service_fee_paise,
        minOrderPaise: pricing.min_order_paise,
      },
      {
        verifiedPageCount: proc.page_count,
        copies: parsed.data.copies,
        colorMode: parsed.data.colorMode,
        paperSize: parsed.data.paperSize,
        orientation: parsed.data.orientation,
        duplex: parsed.data.duplex,
      },
    );
  } catch (err) {
    if (err instanceof UnsupportedPricingError) {
      return errorJson(c, 422, err.code, err.message);
    }
    throw err;
  }

  const ttlSeconds = Math.max(
    60,
    Number.parseInt(c.env.QUOTE_TTL_SECONDS ?? '', 10) || DEFAULT_QUOTE_TTL_SECONDS,
  );
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000).toISOString();

  const quote = await m3Repo.createQuote({
    id: generateId('qt'),
    shopId: shop.id,
    documentId: doc.id,
    documentSha256: proc.document_sha256,
    pricingVersionId: pricing.id,
    verifiedPageCount: proc.page_count,
    copies: parsed.data.copies,
    colorMode: parsed.data.colorMode,
    paperSize: parsed.data.paperSize,
    orientation: parsed.data.orientation,
    duplex: parsed.data.duplex,
    printedPageSides: calc.printedPageSides,
    physicalSheets: calc.physicalSheets,
    billableImpressions: calc.billableImpressions,
    currency: calc.currency,
    totalAmountPaise: calc.totalAmountPaise,
    itemizedJson: JSON.stringify(calc),
    expiresAt,
    nowIso,
  });

  await baseRepo.appendAuditLog({
    shopId: shop.id,
    actorType: 'STUDENT',
    eventType: 'quote.created',
    resourceType: 'quote',
    resourceId: quote.id,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
    metadata: {
      documentId: doc.id,
      pricingVersionId: pricing.id,
      totalAmountPaise: quote.total_amount_paise,
    },
  });

  return c.json({ quote: serializeQuote(quote), requestId: c.get('requestId') }, 201);
});

/**
 * GET /api/v1/quotes/:id
 */
m3Route.get('/quotes/:id', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  const m3Repo = new M3Repository(c.env.DB);
  const baseRepo = new PrintFlowRepository(c.env.DB);
  const quote = await m3Repo.getQuoteById(c.req.param('id'));
  if (!quote) {
    return errorJson(c, 404, 'QUOTE_NOT_FOUND', 'Quote not found.');
  }

  const doc = await m3Repo.getDocumentById(quote.document_id);
  if (!doc) {
    return errorJson(c, 404, 'DOCUMENT_NOT_FOUND', 'Quoted document not found.');
  }
  const uploadAuthErr = await verifyDocumentUploadToken(c, baseRepo, doc.upload_session_id);
  if (uploadAuthErr) return uploadAuthErr;

  const shopHeader = c.req.header('x-shop-id')?.trim();
  if (shopHeader) {
    const shop = await baseRepo.findActiveShop(shopHeader);
    if (!shop || shop.id !== quote.shop_id) {
      return errorJson(c, 403, 'SHOP_MISMATCH', 'Quote does not belong to the requested shop.');
    }
  }

  return c.json({ quote: serializeQuote(quote), requestId: c.get('requestId') });
});

/**
 * POST /api/v1/orders
 * Creates an immutable order from a valid, unexpired, unconsumed quote.
 * Enforces idempotency keys and atomic single-use quote consumption.
 */
m3Route.post('/orders', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Request body must be valid JSON.');
  }

  const parsed = createOrderSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errorJson(
      c,
      400,
      'VALIDATION_ERROR',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }

  const baseRepo = new PrintFlowRepository(c.env.DB);
  const m3Repo = new M3Repository(c.env.DB);

  const shop = await baseRepo.findActiveShop(parsed.data.shopId);
  if (!shop) {
    return errorJson(c, 404, 'SHOP_NOT_FOUND', 'Active shop not found.');
  }

  // Idempotency replay check
  const existingOrder = await m3Repo.getOrderByIdempotencyKey(parsed.data.idempotencyKey);
  if (existingOrder) {
    if (existingOrder.shop_id !== shop.id) {
      return errorJson(c, 409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key belongs to another shop.');
    }
    return c.json({
      order: serializeOrder(existingOrder),
      idempotentReplay: true,
      requestId: c.get('requestId'),
    });
  }

  const quote = await m3Repo.getQuoteById(parsed.data.quoteId);
  if (!quote || quote.shop_id !== shop.id) {
    return errorJson(c, 404, 'QUOTE_NOT_FOUND', 'Quote not found for this shop.');
  }

  const nowIso = new Date().toISOString();
  if (quote.status === 'CONSUMED') {
    return errorJson(c, 409, 'QUOTE_ALREADY_CONSUMED', 'Quote has already been consumed.');
  }
  if (quote.status === 'CANCELLED') {
    return errorJson(c, 409, 'QUOTE_CANCELLED', 'Quote has been cancelled.');
  }
  if (quote.status === 'EXPIRED' || Date.parse(quote.expires_at) <= Date.parse(nowIso)) {
    await m3Repo.markQuoteExpired(quote.id);
    return errorJson(c, 410, 'QUOTE_EXPIRED', 'Quote has expired. Request a new quote.');
  }

  const doc = await m3Repo.getDocumentById(quote.document_id);
  if (!doc || doc.status === 'DELETED') {
    return errorJson(c, 409, 'DOCUMENT_UNAVAILABLE', 'Quoted document is no longer available.');
  }
  const uploadAuthErr = await verifyDocumentUploadToken(c, baseRepo, doc.upload_session_id);
  if (uploadAuthErr) return uploadAuthErr;
  if (doc.sha256_hex && doc.sha256_hex.toLowerCase() !== quote.document_sha256.toLowerCase()) {
    return errorJson(
      c,
      409,
      'DOCUMENT_HASH_CHANGED',
      'Document hash changed after quote generation. Request a new quote.',
    );
  }

  const created = await m3Repo.createOrderFromQuote({
    orderId: generateId('ord'),
    quote,
    idempotencyKey: parsed.data.idempotencyKey,
    nowIso,
  });

  if (!created.ok) {
    return errorJson(c, 409, 'QUOTE_ALREADY_CONSUMED', 'Quote has already been consumed.');
  }

  // Issue independent high-entropy student order access token (returned ONCE, hashed in D1).
  const m6Repo = new M6Repository(c.env.DB);
  const rawOrderToken = generateOrderAccessToken();
  const orderTokenHash = await sha256HexText(rawOrderToken);
  const orderTokenExpiresAt = new Date(
    Date.now() + DEFAULT_ORDER_TOKEN_TTL_HOURS * 3600 * 1000,
  ).toISOString();

  await m6Repo.createStudentOrderToken({
    id: generateId('sat'),
    orderId: created.order.id,
    shopId: shop.id,
    tokenHash: orderTokenHash,
    expiresAt: orderTokenExpiresAt,
    nowIso,
  });

  await baseRepo.appendAuditLog({
    shopId: shop.id,
    actorType: 'STUDENT',
    eventType: 'order.created',
    resourceType: 'order',
    resourceId: created.order.id,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
    metadata: {
      quoteId: quote.id,
      totalAmountPaise: created.order.total_amount_paise,
    },
  });

  const maxAgeSeconds = DEFAULT_ORDER_TOKEN_TTL_HOURS * 3600;
  const secureCookie = shouldUseSecureCookie(c.env.ENVIRONMENT, c.req.url);
  c.header(
    'Set-Cookie',
    buildSetOrderAccessCookieHeader(created.order.id, rawOrderToken, maxAgeSeconds, secureCookie),
  );

  return c.json(
    {
      order: serializeOrder(created.order),
      orderAccessToken: rawOrderToken,
      orderAccessTokenExpiresAt: orderTokenExpiresAt,
      idempotentReplay: false,
      requestId: c.get('requestId'),
    },
    201,
  );
});

/**
 * POST /api/v1/orders/:id/session/logout
 * Explicitly revokes the student order access token and clears the scoped HttpOnly cookie.
 */
m3Route.post('/orders/:id/session/logout', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  const m3Repo = new M3Repository(c.env.DB);
  const m6Repo = new M6Repository(c.env.DB);
  const baseRepo = new PrintFlowRepository(c.env.DB);
  const order = await m3Repo.getOrderById(c.req.param('id'));
  if (!order) {
    return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');
  }

  const tokenErr = await verifyOrderAccessToken(c, m6Repo, order);
  if (tokenErr) return tokenErr;

  const nowIso = new Date().toISOString();
  await m6Repo.revokeStudentOrderToken(order.id, nowIso);
  const secureCookie = shouldUseSecureCookie(c.env.ENVIRONMENT, c.req.url);
  c.header('Set-Cookie', buildClearOrderAccessCookieHeader(order.id, secureCookie));

  await baseRepo.appendAuditLog({
    shopId: order.shop_id,
    actorType: 'STUDENT',
    eventType: 'order.session_revoked',
    resourceType: 'order',
    resourceId: order.id,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
  });

  return c.json({
    revoked: true,
    orderId: order.id,
    requestId: c.get('requestId'),
  });
});

/**
 * GET /api/v1/orders/:id
 */
m3Route.get('/orders/:id', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  const m3Repo = new M3Repository(c.env.DB);
  const m4Repo = new M4Repository(c.env.DB);
  const m6Repo = new M6Repository(c.env.DB);
  const baseRepo = new PrintFlowRepository(c.env.DB);
  const order = await m3Repo.getOrderById(c.req.param('id'));
  if (!order) {
    return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');
  }

  const tokenErr = await verifyOrderAccessToken(c, m6Repo, order);
  if (tokenErr) return tokenErr;

  const shopHeader = c.req.header('x-shop-id')?.trim();
  if (shopHeader) {
    const shop = await baseRepo.findActiveShop(shopHeader);
    if (!shop || shop.id !== order.shop_id) {
      return errorJson(c, 403, 'SHOP_MISMATCH', 'Order does not belong to the requested shop.');
    }
  }

  // Safe, token-authorized print-job status projection (no internal secrets or R2 keys).
  const printJob = await m4Repo.getJobByOrderId(order.id);
  const orderPayload = {
    ...serializeOrder(order),
    printDispatched: printJob !== null,
    printJob: printJob
      ? {
          jobId: printJob.id,
          status: printJob.status,
          attemptCount: printJob.attempt_count,
          spoolerJobId: printJob.spooler_job_id,
          updatedAt: printJob.updated_at,
          completedAt: printJob.completed_at,
        }
      : null,
  };

  return c.json({ order: orderPayload, requestId: c.get('requestId') });
});

/**
 * POST /api/v1/orders/:id/mock-payment
 * Initiates a strictly SIMULATED payment attempt (`isSimulated: true`).
 * Does NOT mark the order PAID directly — only the verified webhook may do that.
 */
m3Route.post('/orders/:id/mock-payment', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  const webhookSecret = c.env.MOCK_PAYMENT_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return errorJson(
      c,
      503,
      'MOCK_SECRET_MISSING',
      'MOCK_PAYMENT_WEBHOOK_SECRET is not configured.',
    );
  }

  let rawBody: unknown = {};
  try {
    rawBody = await c.req.json();
  } catch {
    rawBody = {};
  }

  const parsed = createMockPaymentSchema.safeParse(rawBody);
  if (!parsed.success) {
    return errorJson(c, 400, 'VALIDATION_ERROR', 'Invalid mock payment scenario.');
  }

  const m3Repo = new M3Repository(c.env.DB);
  const m6Repo = new M6Repository(c.env.DB);
  const baseRepo = new PrintFlowRepository(c.env.DB);
  const order = await m3Repo.getOrderById(c.req.param('id'));
  if (!order) {
    return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Order not found.');
  }

  const tokenErr = await verifyOrderAccessToken(c, m6Repo, order);
  if (tokenErr) return tokenErr;
  if (order.status === 'PAID') {
    return errorJson(c, 409, 'ORDER_ALREADY_PAID', 'Order is already PAID.');
  }
  if (order.status === 'CANCELLED' || order.status === 'REFUNDED') {
    return errorJson(
      c,
      409,
      'ORDER_NOT_PAYABLE',
      `Order cannot be paid in state '${order.status}'.`,
    );
  }

  const intent = mockProvider.createPaymentIntent({
    orderId: order.id,
    shopId: order.shop_id,
    amountPaise: order.total_amount_paise,
    currency: order.currency,
  });

  const nowIso = new Date().toISOString();
  const attempt = await m3Repo.createPaymentAttempt({
    id: generateId('pay'),
    orderId: order.id,
    shopId: order.shop_id,
    provider: intent.provider,
    providerReference: intent.providerReference,
    amountPaise: intent.amountPaise,
    currency: intent.currency,
    isSimulated: true,
    nowIso,
  });

  const webhookPayload = mockProvider.buildMockWebhookPayload({
    scenario: parsed.data.scenario as MockPaymentScenario,
    providerReference: intent.providerReference,
    orderId: order.id,
    amountPaise: order.total_amount_paise,
    currency: order.currency,
  });
  const webhookRawBody = JSON.stringify(webhookPayload);
  const webhookSignature = await mockProvider.signWebhookBody(webhookRawBody, webhookSecret);

  await baseRepo.appendAuditLog({
    shopId: order.shop_id,
    actorType: 'STUDENT',
    eventType: 'mock_payment.initiated',
    resourceType: 'payment_attempt',
    resourceId: attempt.id,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
    metadata: {
      orderId: order.id,
      amountPaise: attempt.amount_paise,
      isSimulated: true,
    },
  });

  return c.json(
    {
      paymentAttempt: {
        paymentAttemptId: attempt.id,
        orderId: attempt.order_id,
        provider: attempt.provider,
        providerReference: attempt.provider_reference,
        amountPaise: attempt.amount_paise,
        currency: attempt.currency,
        status: attempt.status,
        isSimulated: true,
      },
      // Convenience for local testing only; order remains AWAITING_PAYMENT until webhook verifies.
      simulatedNotice: 'SIMULATED PAYMENT ONLY — NOT REAL MONEY RECEIVED.',
      localWebhookEnvelope: {
        path: '/api/v1/webhooks/mock-payment',
        signatureHeader: 'X-Mock-Payment-Signature',
        signature: webhookSignature,
        rawBody: webhookRawBody,
      },
      requestId: c.get('requestId'),
    },
    201,
  );
});

/**
 * POST /api/v1/webhooks/mock-payment
 * SOLE authority transitioning an order to PAID in M3.
 * Verifies HMAC-SHA256 over the exact raw request body, amount, currency,
 * order-reference binding, and unique provider_event_id idempotency.
 */
m3Route.post('/webhooks/mock-payment', async (c) => {
  if (!c.env.DB) {
    return errorJson(c, 503, 'BINDINGS_UNAVAILABLE', 'Local D1 binding is not configured.');
  }

  const secret = c.env.MOCK_PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    return errorJson(
      c,
      503,
      'MOCK_SECRET_MISSING',
      'MOCK_PAYMENT_WEBHOOK_SECRET is not configured.',
    );
  }

  const signature = c.req.header('x-mock-payment-signature') ?? '';
  const rawBody = await c.req.text();
  const m3Repo = new M3Repository(c.env.DB);
  const baseRepo = new PrintFlowRepository(c.env.DB);
  const nowIso = new Date().toISOString();

  const signatureValid = await mockProvider.verifyWebhookSignature(rawBody, signature, secret);
  if (!signatureValid) {
    await baseRepo.appendAuditLog({
      shopId: null,
      actorType: 'SYSTEM',
      eventType: 'mock_payment.webhook_invalid_signature',
      resourceType: 'payment_event',
      resourceId: 'unverified',
      requestId: c.get('requestId'),
      outcome: 'DENIED',
    });
    return errorJson(c, 401, 'INVALID_SIGNATURE', 'Webhook HMAC-SHA256 signature verification failed.');
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return errorJson(c, 400, 'INVALID_JSON', 'Webhook body must be valid JSON.');
  }

  const parsed = mockWebhookPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return errorJson(
      c,
      400,
      'VALIDATION_ERROR',
      parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }

  const event = parsed.data;

  // Idempotency: duplicate/replayed provider event IDs never re-apply state transitions.
  const existingEvent = await m3Repo.getPaymentEventByProviderId(event.eventId);
  if (existingEvent) {
    return c.json({
      received: true,
      idempotentReplay: true,
      eventId: event.eventId,
      outcome: existingEvent.outcome,
      requestId: c.get('requestId'),
    });
  }

  const attempt = await m3Repo.getPaymentAttemptByReference(event.providerReference);
  if (!attempt) {
    await m3Repo.recordPaymentEvent({
      provider: 'mock',
      providerEventId: event.eventId,
      orderId: null,
      paymentAttemptId: null,
      eventType: event.eventType,
      signatureValid: true,
      outcome: 'REJECTED',
      reason: 'UNKNOWN_PAYMENT_REFERENCE',
      payloadJson: rawBody,
      receivedAt: nowIso,
    });
    return errorJson(c, 404, 'PAYMENT_NOT_FOUND', 'Unknown mock payment reference.');
  }

  if (attempt.order_id !== event.orderId) {
    await m3Repo.recordPaymentEvent({
      provider: 'mock',
      providerEventId: event.eventId,
      orderId: attempt.order_id,
      paymentAttemptId: attempt.id,
      eventType: event.eventType,
      signatureValid: true,
      outcome: 'REJECTED',
      reason: 'ORDER_REFERENCE_MISMATCH',
      payloadJson: rawBody,
      receivedAt: nowIso,
    });
    return errorJson(c, 409, 'ORDER_MISMATCH', 'Payment reference does not belong to this order.');
  }

  const order = await m3Repo.getOrderById(attempt.order_id);
  if (!order) {
    return errorJson(c, 404, 'ORDER_NOT_FOUND', 'Associated order not found.');
  }

  if (event.amountPaise !== order.total_amount_paise) {
    await m3Repo.recordPaymentEvent({
      provider: 'mock',
      providerEventId: event.eventId,
      orderId: order.id,
      paymentAttemptId: attempt.id,
      eventType: event.eventType,
      signatureValid: true,
      outcome: 'REJECTED',
      reason: 'AMOUNT_MISMATCH',
      payloadJson: rawBody,
      receivedAt: nowIso,
    });
    return errorJson(c, 422, 'AMOUNT_MISMATCH', 'Payment amount does not match immutable order total.');
  }

  if (event.currency.toUpperCase() !== order.currency.toUpperCase()) {
    await m3Repo.recordPaymentEvent({
      provider: 'mock',
      providerEventId: event.eventId,
      orderId: order.id,
      paymentAttemptId: attempt.id,
      eventType: event.eventType,
      signatureValid: true,
      outcome: 'REJECTED',
      reason: 'CURRENCY_MISMATCH',
      payloadJson: rawBody,
      receivedAt: nowIso,
    });
    return errorJson(c, 422, 'CURRENCY_MISMATCH', 'Payment currency does not match immutable order currency.');
  }

  const applied = await m3Repo.applyVerifiedPaymentEvent({
    orderId: order.id,
    paymentAttemptId: attempt.id,
    eventType: event.eventType,
    providerEventId: event.eventId,
    payloadJson: rawBody,
    nowIso,
  });

  // M6-C: Automatically dispatch exactly one M4 print job on verified payment.succeeded.
  let printDispatched = false;
  let dispatchStatus: 'DISPATCHED' | 'ALREADY_DISPATCHED' | 'PENDING_NO_STATION' | 'NOT_APPLICABLE' =
    'NOT_APPLICABLE';
  let dispatchedJobId: string | null = null;

  if (event.eventType === 'payment.succeeded' && applied.order.status === 'PAID') {
    const m4Repo = new M4Repository(c.env.DB);
    const m6Repo = new M6Repository(c.env.DB);
    const existingJob = await m4Repo.getJobByOrderId(applied.order.id);
    if (existingJob) {
      printDispatched = true;
      dispatchStatus = 'ALREADY_DISPATCHED';
      dispatchedJobId = existingJob.id;
    } else {
      const station = await m6Repo.findFirstActiveStationForShop(applied.order.shop_id);
      if (!station) {
        dispatchStatus = 'PENDING_NO_STATION';
        await baseRepo.appendAuditLog({
          shopId: applied.order.shop_id,
          actorType: 'SYSTEM',
          eventType: 'order.dispatch_pending_no_station',
          resourceType: 'order',
          resourceId: applied.order.id,
          requestId: c.get('requestId'),
          outcome: 'SUCCESS',
        });
      } else {
        const snapshot = JSON.parse(applied.order.pricing_snapshot_json) as {
          copies: number;
          colorMode: 'bw' | 'color';
          paperSize: 'A4' | 'A3';
          orientation: 'portrait' | 'landscape';
          duplex: boolean;
        };
        try {
          const createdJob = await m4Repo.createPrintJobFromPaidOrder({
            jobId: generateId('pjob'),
            orderId: applied.order.id,
            shopId: applied.order.shop_id,
            stationId: station.id,
            documentId: applied.order.document_id,
            documentSha256: applied.order.document_sha256,
            printSettingsJson: JSON.stringify({
              copies: snapshot.copies,
              colorMode: snapshot.colorMode,
              paperSize: snapshot.paperSize,
              orientation: snapshot.orientation,
              duplex: snapshot.duplex,
            }),
            nowIso,
          });
          printDispatched = true;
          dispatchStatus = 'DISPATCHED';
          dispatchedJobId = createdJob.id;
        } catch {
          // Concurrent webhook race protected by UNIQUE(order_id)
          const concurrent = await m4Repo.getJobByOrderId(applied.order.id);
          if (concurrent) {
            printDispatched = true;
            dispatchStatus = 'ALREADY_DISPATCHED';
            dispatchedJobId = concurrent.id;
          }
        }
      }
    }
  }

  await baseRepo.appendAuditLog({
    shopId: order.shop_id,
    actorType: 'SYSTEM',
    eventType: `mock_payment.${event.eventType}`,
    resourceType: 'order',
    resourceId: order.id,
    requestId: c.get('requestId'),
    outcome: 'SUCCESS',
    metadata: {
      eventId: event.eventId,
      orderStatus: applied.order.status,
      attemptStatus: applied.attempt.status,
      isSimulated: true,
      printDispatched,
      dispatchStatus,
      dispatchedJobId,
    },
  });

  return c.json({
    received: true,
    idempotentReplay: false,
    eventId: event.eventId,
    order: { ...serializeOrder(applied.order), printDispatched },
    paymentAttemptStatus: applied.attempt.status,
    isSimulated: true,
    printDispatched,
    dispatchStatus,
    printJobId: dispatchedJobId,
    requestId: c.get('requestId'),
  });
});
