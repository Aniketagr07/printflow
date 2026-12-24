import { requestJson } from './client';
import type { QuoteItemized } from './quotes';

export type OrderStatus =
  | 'CREATED'
  | 'AWAITING_PAYMENT'
  | 'PAID'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED';

export type PrintJobStatus =
  | 'QUEUED'
  | 'LEASED'
  | 'ACKNOWLEDGED'
  | 'DOWNLOADING'
  | 'VALIDATING'
  | 'SUBMITTING'
  | 'SUBMITTED'
  | 'SPOOLING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNKNOWN'
  | 'RECONCILIATION_REQUIRED';

export interface PrintJobStatusProjection {
  jobId: string;
  status: PrintJobStatus;
  attemptCount: number;
  spoolerJobId: string | null;
  updatedAt: string;
  completedAt: string | null;
}

export interface OrderInfo {
  orderId: string;
  shopId: string;
  documentId: string;
  quoteId: string;
  idempotencyKey: string;
  documentSha256: string;
  currency: string;
  totalAmountPaise: number;
  pricingSnapshot: {
    quoteId: string;
    pricingVersionId: string;
    verifiedPageCount: number;
    copies: number;
    colorMode: 'bw' | 'color';
    paperSize: 'A4' | 'A3';
    orientation: 'portrait' | 'landscape';
    duplex: boolean;
    printedPageSides: number;
    physicalSheets: number;
    currency: string;
    totalAmountPaise: number;
    itemized: QuoteItemized;
  };
  status: OrderStatus;
  paidAt: string | null;
  createdAt: string;
  updatedAt: string;
  printDispatched: boolean;
  printJob?: PrintJobStatusProjection | null;
}

export interface OrderResponse {
  order: OrderInfo;
  orderAccessToken?: string;
  orderAccessTokenExpiresAt?: string;
  idempotentReplay?: boolean;
  requestId: string;
}

export function createOrder(
  input: {
    shopId: string;
    quoteId: string;
    idempotencyKey: string;
  },
  uploadToken: string,
): Promise<OrderResponse> {
  return requestJson<OrderResponse>('/api/v1/orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${uploadToken}`,
    },
    body: JSON.stringify(input),
  });
}

export function getOrder(
  orderId: string,
  orderAccessToken?: string | null,
  shopId?: string,
  signal?: AbortSignal,
): Promise<OrderResponse> {
  return requestJson<OrderResponse>(`/api/v1/orders/${encodeURIComponent(orderId)}`, {
    signal,
    headers: {
      ...(orderAccessToken ? { Authorization: `Bearer ${orderAccessToken}` } : {}),
      ...(shopId ? { 'X-Shop-Id': shopId } : {}),
    },
  });
}

export function logoutOrderSession(
  orderId: string,
  orderAccessToken?: string | null,
): Promise<{ revoked: boolean; orderId: string; requestId: string }> {
  return requestJson<{ revoked: boolean; orderId: string; requestId: string }>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/session/logout`,
    {
      method: 'POST',
      headers: {
        ...(orderAccessToken ? { Authorization: `Bearer ${orderAccessToken}` } : {}),
      },
    },
  );
}
