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
  /** Individual student order bearer token (in-memory ONLY). */
  orderAccessToken: string | null;
  setShopContext: (shop: ShopInfo, pricing: ShopPricing) => void;
  setUpload: (upload: ActiveUploadState | null) => void;
  setQuote: (quote: QuoteInfo | null) => void;
  setOrder: (order: OrderInfo | null, accessToken?: string | null) => void;
  resetWorkflow: () => void;
}

const PrintFlowContext = createContext<PrintFlowState | null>(null);

export function PrintFlowProvider({ children }: { children: ReactNode }) {
  const [shop, setShop] = useState<ShopInfo | null>(null);
  const [pricing, setPricing] = useState<ShopPricing | null>(null);
  const [upload, setUpload] = useState<ActiveUploadState | null>(null);
  const [quote, setQuote] = useState<QuoteInfo | null>(null);
  const [order, setOrderState] = useState<OrderInfo | null>(null);
  const [orderAccessToken, setOrderAccessToken] = useState<string | null>(null);

  const setShopContext = (nextShop: ShopInfo, nextPricing: ShopPricing) => {
    setShop(nextShop);
    setPricing(nextPricing);
  };

  const setOrder = (nextOrder: OrderInfo | null, accessToken?: string | null) => {
    setOrderState(nextOrder);
    if (accessToken !== undefined) {
      setOrderAccessToken(accessToken);
    } else if (nextOrder === null) {
      setOrderAccessToken(null);
    }
  };

  const resetWorkflow = () => {
    setUpload(null);
    setQuote(null);
    setOrderState(null);
    setOrderAccessToken(null);
  };

  return (
    <PrintFlowContext.Provider
      value={{
        shop,
        pricing,
        upload,
        quote,
        order,
        orderAccessToken,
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
