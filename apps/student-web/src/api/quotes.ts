import { requestJson } from './client';

export interface QuoteItemized {
  pricingVersionId: string;
  pricingVersionNumber: number;
  currency: string;
  pagesPerCopy: number;
  copies: number;
  colorMode: 'bw' | 'color';
  paperSize: 'A4' | 'A3';
  orientation: 'portrait' | 'landscape';
  duplex: boolean;
  appliedTier: {
    minPages: number;
    maxPages: number | null;
    ratePerPageSidePaise: number;
  };
  printedPageSides: number;
  sheetsPerCopy: number;
  physicalSheets: number;
  unitRatePaise: number;
  baseAmountPaise: number;
  duplexDiscountPaise: number;
  serviceFeePaise: number;
  minOrderAdjustmentPaise: number;
  totalAmountPaise: number;
}

export interface QuoteInfo {
  quoteId: string;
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
  itemized: QuoteItemized;
  status: 'CREATED' | 'EXPIRED' | 'CONSUMED' | 'CANCELLED';
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
}

export interface QuoteResponse {
  quote: QuoteInfo;
  requestId: string;
}

export function createQuote(
  input: {
    shopId: string;
    documentId: string;
    copies: number;
    colorMode: 'bw' | 'color';
    paperSize: 'A4';
    orientation: 'portrait' | 'landscape';
    duplex: boolean;
  },
  uploadToken: string,
): Promise<QuoteResponse> {
  return requestJson<QuoteResponse>('/api/v1/quotes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${uploadToken}`,
    },
    body: JSON.stringify(input),
  });
}

export function getQuote(
  quoteId: string,
  shopId: string,
  uploadToken: string,
  signal?: AbortSignal,
): Promise<QuoteResponse> {
  return requestJson<QuoteResponse>(`/api/v1/quotes/${encodeURIComponent(quoteId)}`, {
    signal,
    headers: {
      'X-Shop-Id': shopId,
      Authorization: `Bearer ${uploadToken}`,
    },
  });
}
