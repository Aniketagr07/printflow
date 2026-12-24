export interface HealthResponse {
  status: string;
  service: string;
  version: string;
  environment?: string;
  timestamp: string;
  bindings?: Record<string, boolean | string>;
  limits?: {
    maxUploadSizeBytes?: number;
  };
}

export interface ShopContext {
  shopCode: string;
  isDemoFallback: boolean;
}
