import { createContext, useContext, useState, type ReactNode } from 'react';
import type { OrderInfo, QuoteInfo, ShopInfo, ShopPricing, UploadSessionInfo } from '../api';

export interface ActiveUploadState {
  session: UploadSessionInfo;
  /** Held strictly in memory — NEVER placed in URLs or localStorage. */
  uploadToken: string;
  fileName: string;
  fileSizeBytes: number;
}

export interface PrintFlowState {
  shop: ShopInfo | null;
  pricing: ShopPricing | null;
  upload: ActiveUploadState | null;
  quote: QuoteInfo | null;
  order: OrderInfo | null;
  setShopContext: (shop: ShopInfo, pricing: ShopPricing) => void;
  setUpload: (upload: ActiveUploadState | null) => void;
  setQuote: (quote: QuoteInfo | null) => void;
  setOrder: (order: OrderInfo | null) => void;
  resetWorkflow: () => void;
}

const PrintFlowContext = createContext<PrintFlowState | null>(null);

export function PrintFlowProvider({ children }: { children: ReactNode }) {
  const [shop, setShop] = useState<ShopInfo | null>(null);
  const [pricing, setPricing] = useState<ShopPricing | null>(null);
  const [upload, setUpload] = useState<ActiveUploadState | null>(null);
  const [quote, setQuote] = useState<QuoteInfo | null>(null);
  const [order, setOrder] = useState<OrderInfo | null>(null);

  const setShopContext = (nextShop: ShopInfo, nextPricing: ShopPricing) => {
    setShop(nextShop);
    setPricing(nextPricing);
  };

  const resetWorkflow = () => {
    setUpload(null);
    setQuote(null);
    setOrder(null);
  };

  return (
    <PrintFlowContext.Provider
      value={{
        shop,
        pricing,
        upload,
        quote,
        order,
        setShopContext,
        setUpload,
        setQuote,
        setOrder,
        resetWorkflow,
      }}
    >
      {children}
    </PrintFlowContext.Provider>
  );
}

export function usePrintFlow(): PrintFlowState {
  const ctx = useContext(PrintFlowContext);
  if (!ctx) {
    throw new Error('usePrintFlow must be used inside PrintFlowProvider');
  }
  return ctx;
}
