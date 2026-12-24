/**
 * Parameterized D1 repository for PrintFlow M3 entities:
 *   document_processing, pricing_versions, quotes, orders,
 *   payment_attempts, payment_events.
 */

import type { DuplexPolicy } from '../pricing/calculator';
import { generateId } from '../security/crypto';

export type DocumentProcessingStatus = 'VALIDATED' | 'REJECTED' | 'PROCESSING_FAILED';
export type QuoteStatus = 'CREATED' | 'EXPIRED' | 'CONSUMED' | 'CANCELLED';
export type OrderStatus =
  | 'CREATED'
  | 'AWAITING_PAYMENT'
  | 'PAID'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED';
export type PaymentAttemptStatus = 'CREATED' | 'PENDING' | 'SUCCEEDED' | 'FAILED';

export const VALID_ORDER_TRANSITIONS: Readonly<Record<OrderStatus, ReadonlySet<OrderStatus>>> = {
  CREATED: new Set(['AWAITING_PAYMENT', 'CANCELLED']),
  AWAITING_PAYMENT: new Set(['PAID', 'FAILED', 'CANCELLED']),
  PAID: new Set(['REFUNDED']),
  FAILED: new Set(['AWAITING_PAYMENT', 'CANCELLED']),
  CANCELLED: new Set(),
  REFUNDED: new Set(),
};

export interface DocumentRow {
  id: string;
  shop_id: string;
  upload_session_id: string;
  object_key: string;
  display_name: string;
  expected_mime_type: string;
  detected_mime_type: string | null;
  size_bytes: number;
  sha256_hex: string | null;
  status: string;
  page_count: number | null;
}

export interface DocumentProcessingRow {
  id: string;
  document_id: string;
  shop_id: string;
  document_sha256: string;
  status: DocumentProcessingStatus;
  processor_name: string;
  page_count: number | null;
  page_dimensions_json: string;
  is_encrypted: number;
  error_code: string | null;
  error_message: string | null;
  processed_at: string;
  created_at: string;
  updated_at: string;
}

export interface PricingTierRow {
  id: string;
  pricing_version_id: string;
  paper_size: 'A4' | 'A3';
  color_mode: 'bw' | 'color';
  duplex: number;
  min_pages: number;
  max_pages: number | null;
  rate_per_page_side_paise: number;
  created_at: string;
}

export interface PricingVersionRow {
  id: string;
  shop_id: string;
  version_number: number;
  label: string;
  currency: string;
  a4_bw_per_page_paise: number;
  a4_color_per_page_paise: number;
  a3_bw_per_page_paise: number;
  a3_color_per_page_paise: number;
  duplex_policy: DuplexPolicy;
  duplex_discount_per_sheet_paise: number;
  service_fee_paise: number;
  min_order_paise: number;
  is_active: number;
  is_demo: number;
  created_at: string;
}

export interface QuoteRow {
  id: string;
  shop_id: string;
  document_id: string;
  document_sha256: string;
  pricing_version_id: string;
  verified_page_count: number;
  copies: number;
  color_mode: 'bw' | 'color';
  paper_size: 'A4' | 'A3';
  orientation: 'portrait' | 'landscape';
  duplex: number;
  printed_page_sides: number;
  physical_sheets: number;
  billable_impressions: number;
  currency: string;
  total_amount_paise: number;
  itemized_json: string;
  status: QuoteStatus;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

export interface OrderRow {
  id: string;
  shop_id: string;
  document_id: string;
  quote_id: string;
  idempotency_key: string;
  document_sha256: string;
  currency: string;
  total_amount_paise: number;
  pricing_snapshot_json: string;
  status: OrderStatus;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentAttemptRow {
  id: string;
  order_id: string;
  shop_id: string;
  provider: string;
  provider_reference: string;
  amount_paise: number;
  currency: string;
  status: PaymentAttemptStatus;
  is_simulated: number;
  failure_code: string | null;
  failure_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentEventRow {
  id: string;
  provider: string;
  provider_event_id: string;
  order_id: string | null;
  payment_attempt_id: string | null;
  event_type: string;
  signature_valid: number;
  outcome: 'PROCESSED' | 'DUPLICATE' | 'REJECTED';
  reason: string | null;
  payload_json: string;
  received_at: string;
}

export class M3Repository {
  constructor(private readonly db: D1Database) {}

  async getDocumentById(documentId: string): Promise<DocumentRow | null> {
    const row = await this.db
      .prepare(
        `SELECT id, shop_id, upload_session_id, object_key, display_name,
                expected_mime_type, detected_mime_type, size_bytes, sha256_hex,
                status, page_count
         FROM documents
         WHERE id = ?
         LIMIT 1`,
      )
      .bind(documentId)
      .first<DocumentRow>();
    return row ?? null;
  }

  async getDocumentProcessing(documentId: string): Promise<DocumentProcessingRow | null> {
    const row = await this.db
      .prepare(
        `SELECT * FROM document_processing WHERE document_id = ? LIMIT 1`,
      )
      .bind(documentId)
      .first<DocumentProcessingRow>();
    return row ?? null;
  }

  async upsertDocumentProcessing(input: {
    documentId: string;
    shopId: string;
    documentSha256: string;
    status: DocumentProcessingStatus;
    processorName: string;
    pageCount: number | null;
    pageDimensionsJson: string;
    isEncrypted: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
    nowIso: string;
  }): Promise<DocumentProcessingRow> {
    const id = generateId('proc');
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO document_processing (
            id, document_id, shop_id, document_sha256, status, processor_name,
            page_count, page_dimensions_json, is_encrypted, error_code,
            error_message, processed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(document_id) DO UPDATE SET
            document_sha256 = excluded.document_sha256,
            status = excluded.status,
            processor_name = excluded.processor_name,
            page_count = excluded.page_count,
            page_dimensions_json = excluded.page_dimensions_json,
            is_encrypted = excluded.is_encrypted,
            error_code = excluded.error_code,
            error_message = excluded.error_message,
            processed_at = excluded.processed_at,
            updated_at = excluded.updated_at`,
        )
        .bind(
          id,
          input.documentId,
          input.shopId,
          input.documentSha256,
          input.status,
          input.processorName,
          input.pageCount,
          input.pageDimensionsJson,
          input.isEncrypted ? 1 : 0,
          input.errorCode ?? null,
          input.errorMessage ?? null,
          input.nowIso,
          input.nowIso,
          input.nowIso,
        ),
      this.db
        .prepare(
          `UPDATE documents
           SET page_count = ?,
               status = CASE
                 WHEN ? = 'VALIDATED' THEN 'READY'
                 WHEN ? = 'REJECTED' THEN 'REJECTED'
                 ELSE status
               END,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          input.status === 'VALIDATED' ? input.pageCount : null,
          input.status,
          input.status,
          input.nowIso,
          input.documentId,
        ),
    ]);

    const row = await this.getDocumentProcessing(input.documentId);
    if (!row) {
      throw new Error('Failed to load document_processing record after write.');
    }
    return row;
  }

  async getActivePricing(shopId: string): Promise<PricingVersionRow | null> {
    const row = await this.db
      .prepare(
        `SELECT * FROM pricing_versions
         WHERE shop_id = ? AND is_active = 1
         ORDER BY version_number DESC
         LIMIT 1`,
      )
      .bind(shopId)
      .first<PricingVersionRow>();
    return row ?? null;
  }

  async getPricingTiers(pricingVersionId: string): Promise<PricingTierRow[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM pricing_tiers
         WHERE pricing_version_id = ?
         ORDER BY paper_size, color_mode, duplex, min_pages`,
      )
      .bind(pricingVersionId)
      .all<PricingTierRow>();
    return res.results ?? [];
  }

  async createPricingVersion(input: {
    shopId: string;
    label: string;
    currency: string;
    tiers: Array<{
      paperSize: 'A4' | 'A3';
      colorMode: 'bw' | 'color';
      duplex: boolean;
      minPages: number;
      maxPages: number | null;
      ratePerPageSidePaise: number;
    }>;
    serviceFeePaise: number;
    minOrderPaise: number;
    isDemo: boolean;
    nowIso: string;
  }): Promise<{ pricing: PricingVersionRow; tiers: PricingTierRow[] }> {
    const latest = await this.db
      .prepare(
        `SELECT COALESCE(MAX(version_number), 0) AS max_ver
         FROM pricing_versions
         WHERE shop_id = ?`,
      )
      .bind(input.shopId)
      .first<{ max_ver: number }>();

    const nextVersion = Number(latest?.max_ver ?? 0) + 1;
    const id = generateId('prc');

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(`UPDATE pricing_versions SET is_active = 0 WHERE shop_id = ? AND is_active = 1`)
        .bind(input.shopId),
      this.db
        .prepare(
          `INSERT INTO pricing_versions (
            id, shop_id, version_number, label, currency,
            a4_bw_per_page_paise, a4_color_per_page_paise,
            a3_bw_per_page_paise, a3_color_per_page_paise,
            duplex_policy, duplex_discount_per_sheet_paise,
            service_fee_paise, min_order_paise, is_active, is_demo, created_at
          ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, 'PER_IMPRESSION', 0, ?, ?, 1, ?, ?)`,
        )
        .bind(
          id,
          input.shopId,
          nextVersion,
          input.label,
          input.currency,
          input.serviceFeePaise,
          input.minOrderPaise,
          input.isDemo ? 1 : 0,
          input.nowIso,
        ),
    ];

    for (const tier of input.tiers) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO pricing_tiers (
              id, pricing_version_id, paper_size, color_mode, duplex,
              min_pages, max_pages, rate_per_page_side_paise, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            generateId('pt'),
            id,
            tier.paperSize,
            tier.colorMode,
            tier.duplex ? 1 : 0,
            tier.minPages,
            tier.maxPages,
            tier.ratePerPageSidePaise,
            input.nowIso,
          ),
      );
    }

    await this.db.batch(statements);

    const created = await this.db
      .prepare(`SELECT * FROM pricing_versions WHERE id = ? LIMIT 1`)
      .bind(id)
      .first<PricingVersionRow>();
    if (!created) throw new Error('Failed to load created pricing version.');
    const tiers = await this.getPricingTiers(created.id);
    return { pricing: created, tiers };
  }

  async createQuote(input: {
    id: string;
    shopId: string;
    documentId: string;
    documentSha256: string;
    pricingVersionId: string;
    verifiedPageCount: number;
    copies: number;
    colorMode: 'bw' | 'color';
    paperSize: 'A4' | 'A3';
    orientation: 'portrait' | 'landscape';
    duplex: boolean;
    printedPageSides: number;
    physicalSheets: number;
    billableImpressions: number;
    currency: string;
    totalAmountPaise: number;
    itemizedJson: string;
    expiresAt: string;
    nowIso: string;
  }): Promise<QuoteRow> {
    await this.db
      .prepare(
        `INSERT INTO quotes (
          id, shop_id, document_id, document_sha256, pricing_version_id,
          verified_page_count, copies, color_mode, paper_size, orientation,
          duplex, printed_page_sides, physical_sheets, billable_impressions,
          currency, total_amount_paise, itemized_json, status, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CREATED', ?, ?)`,
      )
      .bind(
        input.id,
        input.shopId,
        input.documentId,
        input.documentSha256,
        input.pricingVersionId,
        input.verifiedPageCount,
        input.copies,
        input.colorMode,
        input.paperSize,
        input.orientation,
        input.duplex ? 1 : 0,
        input.printedPageSides,
        input.physicalSheets,
        input.billableImpressions,
        input.currency,
        input.totalAmountPaise,
        input.itemizedJson,
        input.expiresAt,
        input.nowIso,
      )
      .run();

    const row = await this.getQuoteById(input.id);
    if (!row) throw new Error('Failed to load created quote.');
    return row;
  }

  async getQuoteById(quoteId: string): Promise<QuoteRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM quotes WHERE id = ? LIMIT 1`)
      .bind(quoteId)
      .first<QuoteRow>();
    return row ?? null;
  }

  async markQuoteExpired(quoteId: string): Promise<void> {
    await this.db
      .prepare(`UPDATE quotes SET status = 'EXPIRED' WHERE id = ? AND status = 'CREATED'`)
      .bind(quoteId)
      .run();
  }

  async getOrderById(orderId: string): Promise<OrderRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM orders WHERE id = ? LIMIT 1`)
      .bind(orderId)
      .first<OrderRow>();
    return row ?? null;
  }

  async getOrderByIdempotencyKey(idempotencyKey: string): Promise<OrderRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM orders WHERE idempotency_key = ? LIMIT 1`)
      .bind(idempotencyKey)
      .first<OrderRow>();
    return row ?? null;
  }

  /**
   * Atomically consumes a CREATED, unexpired quote and inserts the order.
   */
  async createOrderFromQuote(input: {
    orderId: string;
    quote: QuoteRow;
    idempotencyKey: string;
    nowIso: string;
  }): Promise<{ ok: true; order: OrderRow } | { ok: false; code: 'QUOTE_ALREADY_CONSUMED' }> {
    const snapshot = {
      quoteId: input.quote.id,
      pricingVersionId: input.quote.pricing_version_id,
      verifiedPageCount: input.quote.verified_page_count,
      copies: input.quote.copies,
      colorMode: input.quote.color_mode,
      paperSize: input.quote.paper_size,
      orientation: input.quote.orientation,
      duplex: input.quote.duplex === 1,
      printedPageSides: input.quote.printed_page_sides,
      physicalSheets: input.quote.physical_sheets,
      billableImpressions: input.quote.billable_impressions,
      currency: input.quote.currency,
      totalAmountPaise: input.quote.total_amount_paise,
      itemized: JSON.parse(input.quote.itemized_json),
    };

    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE quotes
           SET status = 'CONSUMED', consumed_at = ?
           WHERE id = ? AND status = 'CREATED' AND expires_at > ?`,
        )
        .bind(input.nowIso, input.quote.id, input.nowIso),
      this.db
        .prepare(
          `INSERT INTO orders (
            id, shop_id, document_id, quote_id, idempotency_key,
            document_sha256, currency, total_amount_paise,
            pricing_snapshot_json, status, created_at, updated_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING_PAYMENT', ?, ?
          WHERE changes() = 1`,
        )
        .bind(
          input.orderId,
          input.quote.shop_id,
          input.quote.document_id,
          input.quote.id,
          input.idempotencyKey,
          input.quote.document_sha256,
          input.quote.currency,
          input.quote.total_amount_paise,
          JSON.stringify(snapshot),
          input.nowIso,
          input.nowIso,
        ),
    ]);

    const updatedQuoteChanges = results[0]?.meta?.changes ?? 0;
    if (updatedQuoteChanges !== 1) {
      return { ok: false, code: 'QUOTE_ALREADY_CONSUMED' };
    }

    const order = await this.getOrderById(input.orderId);
    if (!order) {
      return { ok: false, code: 'QUOTE_ALREADY_CONSUMED' };
    }
    return { ok: true, order };
  }

  async createPaymentAttempt(input: {
    id: string;
    orderId: string;
    shopId: string;
    provider: string;
    providerReference: string;
    amountPaise: number;
    currency: string;
    isSimulated: boolean;
    nowIso: string;
  }): Promise<PaymentAttemptRow> {
    await this.db
      .prepare(
        `INSERT INTO payment_attempts (
          id, order_id, shop_id, provider, provider_reference,
          amount_paise, currency, status, is_simulated, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'CREATED', ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.orderId,
        input.shopId,
        input.provider,
        input.providerReference,
        input.amountPaise,
        input.currency,
        input.isSimulated ? 1 : 0,
        input.nowIso,
        input.nowIso,
      )
      .run();

    const row = await this.getPaymentAttemptByReference(input.providerReference);
    if (!row) throw new Error('Failed to load created payment attempt.');
    return row;
  }

  async getPaymentAttemptByReference(ref: string): Promise<PaymentAttemptRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM payment_attempts WHERE provider_reference = ? LIMIT 1`)
      .bind(ref)
      .first<PaymentAttemptRow>();
    return row ?? null;
  }

  async getPaymentEventByProviderId(providerEventId: string): Promise<PaymentEventRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM payment_events WHERE provider_event_id = ? LIMIT 1`)
      .bind(providerEventId)
      .first<PaymentEventRow>();
    return row ?? null;
  }

  async recordPaymentEvent(input: {
    provider: string;
    providerEventId: string;
    orderId: string | null;
    paymentAttemptId: string | null;
    eventType: string;
    signatureValid: boolean;
    outcome: 'PROCESSED' | 'DUPLICATE' | 'REJECTED';
    reason?: string | null;
    payloadJson: string;
    receivedAt: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO payment_events (
          id, provider, provider_event_id, order_id, payment_attempt_id,
          event_type, signature_valid, outcome, reason, payload_json, received_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_event_id) DO NOTHING`,
      )
      .bind(
        generateId('pevt'),
        input.provider,
        input.providerEventId,
        input.orderId,
        input.paymentAttemptId,
        input.eventType,
        input.signatureValid ? 1 : 0,
        input.outcome,
        input.reason ?? null,
        input.payloadJson,
        input.receivedAt,
      )
      .run();
  }

  async applyVerifiedPaymentEvent(input: {
    orderId: string;
    paymentAttemptId: string;
    eventType: 'payment.succeeded' | 'payment.failed' | 'payment.pending';
    providerEventId: string;
    payloadJson: string;
    nowIso: string;
  }): Promise<{ order: OrderRow; attempt: PaymentAttemptRow }> {
    const nextAttemptStatus: PaymentAttemptStatus =
      input.eventType === 'payment.succeeded'
        ? 'SUCCEEDED'
        : input.eventType === 'payment.failed'
          ? 'FAILED'
          : 'PENDING';

    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `INSERT INTO payment_events (
            id, provider, provider_event_id, order_id, payment_attempt_id,
            event_type, signature_valid, outcome, reason, payload_json, received_at
          ) VALUES (?, 'mock', ?, ?, ?, ?, 1, 'PROCESSED', NULL, ?, ?)`,
        )
        .bind(
          generateId('pevt'),
          input.providerEventId,
          input.orderId,
          input.paymentAttemptId,
          input.eventType,
          input.payloadJson,
          input.nowIso,
        ),
      this.db
        .prepare(
          `UPDATE payment_attempts
           SET status = ?, updated_at = ?
           WHERE id = ? AND status != 'SUCCEEDED'`,
        )
        .bind(nextAttemptStatus, input.nowIso, input.paymentAttemptId),
    ];

    if (input.eventType === 'payment.succeeded') {
      statements.push(
        this.db
          .prepare(
            `UPDATE orders
             SET status = 'PAID', paid_at = COALESCE(paid_at, ?), updated_at = ?
             WHERE id = ? AND status IN ('CREATED', 'AWAITING_PAYMENT', 'FAILED')`,
          )
          .bind(input.nowIso, input.nowIso, input.orderId),
      );
    } else if (input.eventType === 'payment.failed') {
      statements.push(
        this.db
          .prepare(
            `UPDATE orders
             SET status = 'FAILED', updated_at = ?
             WHERE id = ? AND status IN ('AWAITING_PAYMENT')`,
          )
          .bind(input.nowIso, input.orderId),
      );
    }

    await this.db.batch(statements);

    const order = await this.getOrderById(input.orderId);
    const attempt = await this.db
      .prepare(`SELECT * FROM payment_attempts WHERE id = ? LIMIT 1`)
      .bind(input.paymentAttemptId)
      .first<PaymentAttemptRow>();

    if (!order || !attempt) {
      throw new Error('Failed to reload order or payment attempt after webhook apply.');
    }
    return { order, attempt };
  }
}
