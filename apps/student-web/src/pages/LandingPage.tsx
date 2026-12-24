import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Info,
  PackageCheck,
  QrCode,
  ShieldCheck,
  Store,
  UploadCloud,
} from 'lucide-react';
import { Button, Card } from '../components/ui';
import { env } from '../lib/env';
import { apiClient } from '../services/apiClient';
import type { ShopContext } from '../types';

const SHOP_CODE_PATTERN = /^[A-Za-z0-9_-]{2,40}$/;

function resolveShopContext(rawShop: string | null): ShopContext {
  const trimmed = rawShop?.trim() ?? '';
  if (SHOP_CODE_PATTERN.test(trimmed)) {
    return {
      shopCode: trimmed.toUpperCase(),
      isDemoFallback: false,
    };
  }
  return {
    shopCode: env.VITE_DEFAULT_SHOP_CODE,
    isDemoFallback: true,
  };
}

const FLOW_STEPS = [
  {
    icon: UploadCloud,
    title: 'Upload document',
    description: 'Send your PDF or image directly from your phone browser.',
  },
  {
    icon: ShieldCheck,
    title: 'Review & pay',
    description: 'Confirm page count, print settings, and pay securely.',
  },
  {
    icon: PackageCheck,
    title: 'Collect privately',
    description: 'Unlock your assigned compartment with a one-time QR code.',
  },
] as const;

export function LandingPage() {
  const [searchParams] = useSearchParams();
  const [showPreviewNotice, setShowPreviewNotice] = useState(false);

  const shop = resolveShopContext(searchParams.get('shop'));

  const healthQuery = useQuery({
    queryKey: ['api-health'],
    queryFn: ({ signal }) => apiClient.getHealth(signal),
    retry: false,
    staleTime: 60_000,
  });

  const apiStatusLabel = healthQuery.isLoading
    ? 'Checking API…'
    : healthQuery.isSuccess
      ? `API online (${healthQuery.data.version})`
      : 'API offline (M0 local)';

  return (
    <div className="flex flex-col gap-6 sm:gap-8">
      <section className="flex flex-col gap-4">
        <div className="inline-flex w-fit items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-600 shadow-sm">
          <span
            className={`h-2 w-2 rounded-full ${
              healthQuery.isSuccess
                ? 'bg-emerald-500'
                : healthQuery.isLoading
                  ? 'bg-amber-400'
                  : 'bg-slate-400'
            }`}
            aria-hidden="true"
          />
          <span>{apiStatusLabel}</span>
        </div>

        <div className="space-y-2.5">
          <h1 className="text-3xl font-bold tracking-tight text-slate-900 sm:text-4xl">
            Smart printing. Zero waiting.
          </h1>
          <p className="max-w-xl text-base leading-relaxed text-slate-600 sm:text-lg">
            Self-service QR photocopy and printing. Scan the shop code, upload
            your document from your phone, pay online, and pick up your prints
            without waiting at the counter.
          </p>
        </div>
      </section>

      <Card className="flex flex-col gap-5">
        <div className="flex flex-col justify-between gap-3 border-b border-slate-100 pb-4 sm:flex-row sm:items-center">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
              <Store className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-slate-500">
                Selected print shop
              </p>
              <p className="font-mono text-base font-semibold text-slate-900">
                {shop.shopCode}
              </p>
            </div>
          </div>

          <span className="inline-flex w-fit items-center gap-1.5 rounded-md bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">
            <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
            {shop.isDemoFallback ? 'Demo placeholder' : 'QR query detected'}
          </span>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Button
            size="lg"
            className="w-full sm:w-auto"
            onClick={() => setShowPreviewNotice((open) => !open)}
          >
            <UploadCloud className="h-5 w-5" aria-hidden="true" />
            Upload document (M0 preview)
          </Button>
          <p className="text-xs text-slate-500">
            Tip: append <code className="rounded bg-slate-100 px-1 py-0.5 font-mono text-slate-700">?shop=CAMPUS-01</code> to preview shop detection.
          </p>
        </div>

        {showPreviewNotice && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-lg border border-indigo-200 bg-indigo-50/70 p-3.5 text-sm text-indigo-950"
          >
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
            <p className="leading-relaxed">
              This is an <strong>M0 foundation placeholder</strong>. Secure file
              upload, preflight page counting, pricing quotes, payment checkout,
              and locker pickup will be enabled in upcoming milestones (M1+).
            </p>
          </div>
        )}
      </Card>

      <section aria-label="How PrintFlow works" className="grid gap-3 sm:grid-cols-3 sm:gap-4">
        {FLOW_STEPS.map(({ icon: Icon, title, description }, index) => (
          <Card key={title} className="flex flex-col gap-2.5 p-4 sm:p-5">
            <div className="flex items-center justify-between">
              <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
                <Icon className="h-4 w-4" aria-hidden="true" />
              </span>
              <span className="font-mono text-xs font-medium text-slate-400">
                0{index + 1}
              </span>
            </div>
            <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
            <p className="text-xs leading-relaxed text-slate-600">
              {description}
            </p>
          </Card>
        ))}
      </section>
    </div>
  );
}
