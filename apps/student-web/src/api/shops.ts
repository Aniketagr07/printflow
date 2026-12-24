import { requestJson } from './client';

export interface PricingTier {
  paperSize: 'A4' | 'A3';
  colorMode: 'bw' | 'color';
  duplex: boolean;
  minPages: number;
  maxPages: number | null;
  ratePerPageSidePaise: number;
}

export interface ShopInfo {
  id: string;
  code: string;
  name: string;
  currency: string;
}

export interface ShopPricing {
  id: string;
  shopId: string;
  versionNumber: number;
  label: string;
  currency: string;
  serviceFeePaise: number;
  minOrderPaise: number;
  isActive: boolean;
  isDemo: boolean;
  createdAt: string;
  tiers: PricingTier[];
}

export interface ShopPricingResponse {
  shop: ShopInfo;
  pricing: ShopPricing;
  requestId: string;
}

export function getShopPricing(
  shopCodeOrId: string,
  signal?: AbortSignal,
): Promise<ShopPricingResponse> {
  return requestJson<ShopPricingResponse>(
    `/api/v1/shops/${encodeURIComponent(shopCodeOrId)}/pricing`,
    { signal },
  );
}
