export interface HealthResponse {
  status: string;
  service: string;
  version: string;
  environment?: string;
  timestamp: string;
  bindings?: Record<string, boolean | string>;
}

export interface ShopContext {
  shopCode: string;
  isDemoFallback: boolean;
}
