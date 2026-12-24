import { requestJson } from './client';
import type { QuoteItemized } from './quotes';

export type OrderStatus =
  | 'CREATED'
  | 'AWAITING_PAYMENT'
  | 'PAID'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED';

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
}

export interface OrderResponse {
  order: OrderInfo;
  idempotentReplay?: boolean;
  requestId: string;
}

export function createOrder(input: {
  shopId: string;
  quoteId: string;
  idempotencyKey: string;
}): Promise<OrderResponse> {
  return requestJson<OrderResponse>('/api/v1/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export function getOrder(
  orderId: string,
  shopId?: string,
  signal?: AbortSignal,
): Promise<OrderResponse> {
  return requestJson<OrderResponse>(`/api/v1/orders/${encodeURIComponent(orderId)}`, {
    signal,
    headers: shopId ? { 'X-Shop-Id': shopId } : undefined,
  });
}
