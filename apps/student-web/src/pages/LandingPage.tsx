import { useRef, useState, type DragEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  FileUp,
  Lock,
  QrCode,
  RefreshCw,
  Store,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  ApiError,
  completeUpload,
  createUploadSession,
  getShopPricing,
  preflightUpload,
  uploadPdfWithProgress,
  type PricingTier,
} from '../api';
import { Button, Card, StatusBadge, StepIndicator } from '../components/ui';
import { usePrintFlow } from '../context/PrintFlowContext';
import { env } from '../lib/env';
import { formatBytes, formatPaiseToInr, safeDisplayFilename } from '../lib/format';
import { apiClient } from '../services/apiClient';

const SHOP_CODE_PATTERN = /^[A-Za-z0-9_-]{2,64}$/;

function resolveShopParam(raw: string | null): { code: string; isFallback: boolean } {
  const clean = raw?.trim() ?? '';
  if (SHOP_CODE_PATTERN.test(clean)) {
    return { code: clean.toUpperCase(), isFallback: false };
  }
  return { code: env.VITE_DEFAULT_SHOP_ID, isFallback: true };
}

function summarizeRateTable(tiers: PricingTier[]) {
  const findRate = (color: 'bw' | 'color', duplex: boolean, minPages: number) =>
    tiers.find(
      (t) =>
        t.paperSize === 'A4' &&
        t.colorMode === color &&
        t.duplex === duplex &&
        t.minPages === minPages,
    )?.ratePerPageSidePaise;

  return [
    {
      label: 'Colour · Single-sided',
      t1: findRate('color', false, 1),
      t2: findRate('color', false, 11),
      t3: findRate('color', false, 101),
    },
    {
      label: 'B&W · Single-sided',
      t1: findRate('bw', false, 1),
      t2: findRate('bw', false, 11),
      t3: findRate('bw', false, 101),
    },
    {
      label: 'Colour · Double-sided',
      t1: findRate('color', true, 1),
      t2: findRate('color', true, 11),
      t3: findRate('color', true, 101),
    },
    {
      label: 'B&W · Double-sided',
      t1: findRate('bw', true, 1),
      t2: findRate('bw', true, 11),
      t3: findRate('bw', true, 101),
    },
  ];
}

export function LandingPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { setShopContext, setUpload, setQuote, setOrder } = usePrintFlow();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadStage, setUploadStage] = useState<
    'idle' | 'creating' | 'uploading' | 'completing' | 'screening' | 'error'
  >('idle');
  const [uploadPercent, setUploadPercent] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const shopParam = resolveShopParam(searchParams.get('shop'));

  const healthQuery = useQuery({
    queryKey: ['api-health'],
    queryFn: ({ signal }) => apiClient.getHealth(signal),
    retry: false,
    staleTime: 60_000,
  });

  const shopQuery = useQuery({
    queryKey: ['shop-pricing', shopParam.code],
    queryFn: ({ signal }) => getShopPricing(shopParam.code, signal),
    retry: 1,
    staleTime: 60_000,
  });

  const shopData = shopQuery.data;
  const maxPdfBytes =
    healthQuery.data?.limits?.maxUploadSizeBytes ?? env.VITE_MAX_UPLOAD_SIZE_BYTES;
  const isBusy =
    uploadStage === 'creating' ||
    uploadStage === 'uploading' ||
    uploadStage === 'completing' ||
    uploadStage === 'screening';

  const handleFilePicked = (file: File | undefined) => {
    setUploadError(null);
    if (!file) return;

    const lowerName = file.name.toLowerCase();
    if (!lowerName.endsWith('.pdf') && file.type !== 'application/pdf') {
      setSelectedFile(null);
      setUploadError('Only PDF files are supported. Please select a .pdf document.');
      return;
    }
    if (file.size === 0) {
      setSelectedFile(null);
      setUploadError('Selected PDF file is empty (0 bytes).');
      return;
    }
    if (file.size > maxPdfBytes) {
      setSelectedFile(null);
      setUploadError(
        `File exceeds maximum size of ${formatBytes(maxPdfBytes)}.`,
      );
      return;
    }

    setSelectedFile(file);
    setUploadPercent(0);
    setUploadStage('idle');
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (isBusy) return;
    handleFilePicked(event.dataTransfer.files?.[0]);
  };

  const handleCancelUpload = () => {
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    setUploadStage('idle');
    setUploadPercent(0);
    setUploadError('Upload cancelled. You can retry whenever ready.');
  };

  const handleStartUpload = async () => {
    if (!selectedFile || !shopData || isBusy) return;
    setUploadError(null);
    setUploadPercent(0);

    const abortController = new AbortController();
    uploadAbortRef.current = abortController;

    try {
      setUploadStage('creating');
      const created = await createUploadSession({
        shopId: shopData.shop.code,
        fileName: safeDisplayFilename(selectedFile.name),
        mimeType: 'application/pdf',
        expectedSizeBytes: selectedFile.size,
      });

      setUploadStage('uploading');
      await uploadPdfWithProgress({
        uploadPath: created.uploadPath,
        uploadToken: created.uploadToken,
        shopId: shopData.shop.code,
        file: selectedFile,
        onProgress: setUploadPercent,
        signal: abortController.signal,
      });

      setUploadStage('completing');
      await completeUpload(created.sessionId, created.uploadToken, shopData.shop.code);

      setUploadStage('screening');
      const screened = await preflightUpload(
        created.sessionId,
        created.uploadToken,
        shopData.shop.code,
      );

      if (!screened.preflight.passed) {
        setUploadStage('error');
        setUploadError(
          screened.preflight.rejectionMessage ??
            'Uploaded file did not pass initial security screening.',
        );
        return;
      }

      setShopContext(shopData.shop, shopData.pricing);
      setQuote(null);
      setOrder(null);
      setUpload({
        session: screened.session,
        uploadToken: created.uploadToken,
        fileName: safeDisplayFilename(selectedFile.name),
        fileSizeBytes: selectedFile.size,
      });

      navigate('/configure');
    } catch (err) {
      setUploadStage('error');
      if (err instanceof ApiError) {
        setUploadError(err.message);
      } else {
        setUploadError('Unable to upload PDF. Check your connection and try again.');
      }
    } finally {
      uploadAbortRef.current = null;
    }
  };

  const apiBadge = healthQuery.isLoading ? (
    <StatusBadge tone="amber">Checking API…</StatusBadge>
  ) : healthQuery.isSuccess ? (
    <StatusBadge tone="emerald">API online ({healthQuery.data.version})</StatusBadge>
  ) : (
    <StatusBadge tone="neutral">API offline (M0 local)</StatusBadge>
  );

  const stageLabel: Record<typeof uploadStage, string> = {
    idle: '',
    creating: 'Creating secure upload session…',
    uploading: `Uploading PDF… ${uploadPercent}%`,
    completing: 'Verifying uploaded file…',
    screening: 'Running initial file screening…',
    error: 'Upload failed',
  };

  return (
    <div className="flex flex-col gap-5 sm:gap-6">
      <StepIndicator currentStep={1} />

      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {apiBadge}
          {shopParam.isFallback ? (
            <StatusBadge tone="indigo">Demo placeholder</StatusBadge>
          ) : (
            <StatusBadge tone="emerald">
              <QrCode className="h-3 w-3" aria-hidden="true" />
              QR query detected
            </StatusBadge>
          )}
        </div>

        <div className="space-y-1.5">
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Smart printing. Zero waiting.
          </h1>
          <p className="text-sm leading-relaxed text-slate-600 sm:text-base">
            Upload your PDF from your phone, check the official A4 price, and track your
            order without waiting at the counter.
          </p>
        </div>
      </section>

      {/* Shop Identity Card */}
      <Card className="p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
              <Store className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
                Selected print shop
              </p>
              <p className="font-mono text-sm font-semibold text-slate-900 sm:text-base">
                {shopParam.code}
              </p>
              {shopData && (
                <p className="text-xs text-slate-600">{shopData.shop.name}</p>
              )}
            </div>
          </div>

          {shopQuery.isError && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => shopQuery.refetch()}
              aria-label="Retry loading shop"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry
            </Button>
          )}
        </div>

        {shopQuery.isError && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
            <span>
              Could not verify shop <strong>{shopParam.code}</strong>. Make sure the local
              API is running with seeded shops, or scan a valid shop QR code.
            </span>
          </div>
        )}
      </Card>

      {/* Upload Card */}
      <Card className="flex flex-col gap-4 p-4 sm:p-6">
        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (!isBusy) setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors ${
            isDragging
              ? 'border-indigo-500 bg-indigo-50'
              : 'border-slate-300 bg-slate-50/70 hover:border-indigo-400'
          }`}
        >
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-indigo-100 text-indigo-600">
            <FileUp className="h-6 w-6" aria-hidden="true" />
          </div>

          <div className="space-y-1">
            <p className="text-sm font-semibold text-slate-900">
              {selectedFile
                ? safeDisplayFilename(selectedFile.name)
                : 'Choose a PDF to print'}
            </p>
            <p className="text-xs text-slate-500">
              {selectedFile
                ? `${formatBytes(selectedFile.size)} · Ready to upload`
                : `PDF only · Max ${formatBytes(maxPdfBytes)} · Stored privately`}
            </p>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept="application/pdf,.pdf"
            className="sr-only"
            id="pdf-file-input"
            onChange={(e) => handleFilePicked(e.target.files?.[0])}
            disabled={isBusy}
          />

          <Button
            variant="secondary"
            size="md"
            disabled={isBusy}
            onClick={() => fileInputRef.current?.click()}
            className="min-h-[44px]"
          >
            <UploadCloud className="h-4 w-4" aria-hidden="true" />
            {selectedFile ? 'Choose a different PDF' : 'Choose PDF file'}
          </Button>
        </div>

        {isBusy && (
          <div className="space-y-2" role="status" aria-live="polite">
            <div className="flex items-center justify-between text-xs font-medium text-slate-700">
              <span>{stageLabel[uploadStage]}</span>
              <button
                type="button"
                onClick={handleCancelUpload}
                className="inline-flex items-center gap-1 text-red-600 hover:text-red-700"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
                Cancel
              </button>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
              <div
                className="h-full rounded-full bg-indigo-600 transition-all"
                style={{
                  width: `${
                    uploadStage === 'uploading'
                      ? Math.max(5, uploadPercent)
                      : uploadStage === 'creating'
                        ? 10
                        : 100
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        {uploadError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800 sm:text-sm"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
            <span>{uploadError}</span>
          </div>
        )}

        <Button
          size="lg"
          className="min-h-[48px] w-full"
          disabled={!selectedFile || !shopData || isBusy}
          onClick={handleStartUpload}
        >
          <UploadCloud className="h-5 w-5" aria-hidden="true" />
          {isBusy ? stageLabel[uploadStage] : 'Upload & Continue'}
        </Button>

        <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-500">
          <Lock className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
          <span>Encrypted transfer · Private storage · Never shared with other students</span>
        </div>
      </Card>

      {/* Official A4 Rate Card */}
      {shopData && (
        <Card className="p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">
              Official A4 Rates (per printed page-side)
            </h2>
            <span className="text-[11px] font-medium text-slate-500">A4 only</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[280px] text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2 pr-2 font-medium">Mode</th>
                  <th className="px-2 py-2 text-right font-medium">1–10</th>
                  <th className="px-2 py-2 text-right font-medium">11–100</th>
                  <th className="py-2 pl-2 text-right font-medium">101+</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-800">
                {summarizeRateTable(shopData.pricing.tiers).map((row) => (
                  <tr key={row.label}>
                    <td className="py-2 pr-2 font-medium">{row.label}</td>
                    <td className="px-2 py-2 text-right font-mono">
                      {row.t1 !== undefined ? formatPaiseToInr(row.t1) : '—'}
                    </td>
                    <td className="px-2 py-2 text-right font-mono">
                      {row.t2 !== undefined ? formatPaiseToInr(row.t2) : '—'}
                    </td>
                    <td className="py-2 pl-2 text-right font-mono">
                      {row.t3 !== undefined ? formatPaiseToInr(row.t3) : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
