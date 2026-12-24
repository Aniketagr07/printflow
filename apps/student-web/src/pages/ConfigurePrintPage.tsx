import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileText,
  Loader2,
  ShieldAlert,
} from 'lucide-react';
import {
  ApiError,
  createOrder,
  createQuote,
  getDocumentProcessing,
} from '../api';
import { Button, Card, StatusBadge, StepIndicator } from '../components/ui';
import { usePrintFlow } from '../context/PrintFlowContext';
import { formatBytes, formatCountdown, formatPaiseToInr } from '../lib/format';

export function ConfigurePrintPage() {
  const navigate = useNavigate();
  const { shop, upload, quote, setQuote, setOrder } = usePrintFlow();

  const [colorMode, setColorMode] = useState<'bw' | 'color'>('bw');
  const [duplex, setDuplex] = useState(false);
  const [orientation, setOrientation] = useState<'portrait' | 'landscape'>('portrait');
  const [copies, setCopies] = useState(1);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [orderIdempotencyKey, setOrderIdempotencyKey] = useState(() =>
    crypto.randomUUID(),
  );

  // Poll authoritative document processing status (NEVER trust client page count).
  const processingQuery = useQuery({
    queryKey: ['doc-processing', upload?.session.documentId],
    enabled: Boolean(upload?.session.documentId && upload?.uploadToken),
    queryFn: ({ signal }) =>
      getDocumentProcessing(upload!.session.documentId, upload!.uploadToken, signal),
    refetchInterval: (query) => {
      const status = query.state.data?.processing.status;
      if (status === 'VALIDATED' || status === 'REJECTED' || status === 'PROCESSING_FAILED') {
        return false;
      }
      return 3000;
    },
    retry: false,
  });

  useEffect(() => {
    if (!quote) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [quote]);

  // Changing any print setting invalidates the previous quote (immutable single-use).
  const invalidateQuote = () => {
    if (quote) {
      setQuote(null);
      setOrderIdempotencyKey(crypto.randomUUID());
    }
  };

  const quoteMutation = useMutation({
    mutationFn: () =>
      createQuote(
        {
          shopId: shop!.code,
          documentId: upload!.session.documentId,
          copies,
          colorMode,
          paperSize: 'A4',
          orientation,
          duplex,
        },
        upload!.uploadToken,
      ),
    onSuccess: (res) => {
      setQuote(res.quote);
      setOrderIdempotencyKey(crypto.randomUUID());
    },
  });

  const orderMutation = useMutation({
    mutationFn: () =>
      createOrder(
        {
          shopId: shop!.code,
          quoteId: quote!.quoteId,
          idempotencyKey: orderIdempotencyKey,
        },
        upload!.uploadToken,
      ),
    onSuccess: (res) => {
      setOrder(res.order, res.orderAccessToken ?? null);
      navigate(`/order/${encodeURIComponent(res.order.orderId)}`);
    },
  });

  if (!upload || !shop) {
    return (
      <div className="flex flex-col gap-5">
        <StepIndicator currentStep={2} />
        <Card className="flex flex-col items-center gap-3 p-6 text-center">
          <FileText className="h-8 w-8 text-slate-400" aria-hidden="true" />
          <h1 className="text-lg font-semibold text-slate-900">No active upload session</h1>
          <p className="text-sm text-slate-600">
            Start by uploading a PDF from your shop&apos;s QR page.
          </p>
          <Link to="/">
            <Button>Back to upload</Button>
          </Link>
        </Card>
      </div>
    );
  }

  const proc = processingQuery.data?.processing;
  const isValidated = proc?.status === 'VALIDATED' && Boolean(proc.pageCount);
  const isRejected = proc?.status === 'REJECTED' || proc?.status === 'PROCESSING_FAILED';
  const quoteExpired =
    quote !== null && Date.parse(quote.expiresAt) <= nowMs;

  return (
    <div className="flex flex-col gap-5 sm:gap-6">
      <StepIndicator currentStep={quote ? 3 : 2} />

      <div className="flex items-center justify-between">
        <Link
          to={`/?shop=${encodeURIComponent(shop.code)}`}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Change PDF
        </Link>
        <StatusBadge tone="indigo">{shop.code}</StatusBadge>
      </div>

      {/* Document Status Card */}
      <Card className="flex flex-col gap-3 p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-indigo-50 text-indigo-600">
              <FileText className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm font-semibold text-slate-900">{upload.fileName}</p>
              <p className="text-xs text-slate-500">
                {formatBytes(upload.fileSizeBytes)} · Screening passed
              </p>
            </div>
          </div>

          {isValidated ? (
            <StatusBadge tone="emerald">
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              {proc!.pageCount} {proc!.pageCount === 1 ? 'page' : 'pages'}
            </StatusBadge>
          ) : isRejected ? (
            <StatusBadge tone="red">Rejected</StatusBadge>
          ) : (
            <StatusBadge tone="amber">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              Validating
            </StatusBadge>
          )}
        </div>

        {!isValidated && !isRejected && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            Waiting for the shop processing agent to validate your PDF and confirm
            the authoritative page count. Quotes unlock automatically once complete.
          </div>
        )}

        {isRejected && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
            <span>{proc?.errorMessage ?? 'Document validation failed.'}</span>
          </div>
        )}
      </Card>

      {/* Print Options */}
      <Card className="flex flex-col gap-4 p-4 sm:p-5">
        <div className="flex items-center justify-between">
          <h1 className="text-base font-semibold text-slate-900">Print settings</h1>
          <span className="text-xs text-slate-500">Paper: A4 only</span>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-xs font-medium uppercase tracking-wide text-slate-500">
            Colour mode
          </legend>
          <div className="grid grid-cols-2 gap-2.5">
            {(
              [
                { value: 'bw', label: 'Black & White' },
                { value: 'color', label: 'Colour' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => {
                  setColorMode(opt.value);
                  invalidateQuote();
                }}
                className={`min-h-[44px] rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                  colorMode === opt.value
                    ? 'border-indigo-600 bg-indigo-50 text-indigo-700'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-xs font-medium uppercase tracking-wide text-slate-500">
            Sides
          </legend>
          <div className="grid grid-cols-2 gap-2.5">
            {[
              { value: false, label: 'Single-sided' },
              { value: true, label: 'Double-sided' },
            ].map((opt) => (
              <button
                key={String(opt.value)}
                type="button"
                onClick={() => {
                  setDuplex(opt.value);
                  invalidateQuote();
                }}
                className={`min-h-[44px] rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                  duplex === opt.value
                    ? 'border-indigo-600 bg-indigo-50 text-indigo-700'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </fieldset>

        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label
              htmlFor="orientation-select"
              className="block text-xs font-medium uppercase tracking-wide text-slate-500"
            >
              Orientation
            </label>
            <select
              id="orientation-select"
              value={orientation}
              onChange={(e) => {
                setOrientation(e.target.value as 'portrait' | 'landscape');
                invalidateQuote();
              }}
              className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            >
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="copies-input"
              className="block text-xs font-medium uppercase tracking-wide text-slate-500"
            >
              Copies (1–50)
            </label>
            <input
              id="copies-input"
              type="number"
              min={1}
              max={50}
              value={copies}
              onChange={(e) => {
                const next = Math.max(1, Math.min(50, Number(e.target.value) || 1));
                setCopies(next);
                invalidateQuote();
              }}
              className="min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-100"
            />
          </div>
        </div>

        <p className="flex items-start gap-2 rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
          <span>
            Only <strong>A4</strong> is currently supported. <strong>A3</strong> is not yet
            available and cannot be silently substituted.
          </span>
        </p>

        {quoteMutation.isError && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
          >
            {quoteMutation.error instanceof ApiError
              ? quoteMutation.error.message
              : 'Could not calculate quote.'}
          </div>
        )}

        <Button
          size="lg"
          variant={quote && !quoteExpired ? 'secondary' : 'primary'}
          className="min-h-[48px] w-full"
          disabled={!isValidated || quoteMutation.isPending}
          onClick={() => quoteMutation.mutate()}
        >
          {quoteMutation.isPending ? 'Calculating price…' : 'Get official price quote'}
        </Button>
      </Card>

      {/* Immutable Server Quote Card */}
      {quote && (
        <Card className="flex flex-col gap-4 border-indigo-200 bg-white p-4 sm:p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900">Your quote</h2>
            <StatusBadge tone={quoteExpired ? 'red' : 'amber'}>
              <Clock className="h-3 w-3" aria-hidden="true" />
              {quoteExpired ? 'Expired' : `Expires in ${formatCountdown(quote.expiresAt, nowMs)}`}
            </StatusBadge>
          </div>

          <dl className="grid grid-cols-2 gap-y-2 text-sm">
            <dt className="text-slate-500">Verified pages</dt>
            <dd className="text-right font-medium text-slate-900">{quote.verifiedPageCount}</dd>
            <dt className="text-slate-500">Copies</dt>
            <dd className="text-right font-medium text-slate-900">{quote.copies}</dd>
            <dt className="text-slate-500">Printed page-sides</dt>
            <dd className="text-right font-medium text-slate-900">{quote.printedPageSides}</dd>
            <dt className="text-slate-500">Physical sheets</dt>
            <dd className="text-right font-medium text-slate-900">{quote.physicalSheets}</dd>
            <dt className="text-slate-500">Rate per page-side</dt>
            <dd className="text-right font-mono font-medium text-slate-900">
              {formatPaiseToInr(quote.itemized.unitRatePaise)}
            </dd>
            <dt className="border-t border-slate-100 pt-2 text-base font-semibold text-slate-900">
              Total payable
            </dt>
            <dd className="border-t border-slate-100 pt-2 text-right font-mono text-lg font-bold text-indigo-700">
              {formatPaiseToInr(quote.totalAmountPaise)}
            </dd>
          </dl>

          {orderMutation.isError && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800"
            >
              {orderMutation.error instanceof ApiError
                ? orderMutation.error.message
                : 'Could not create order.'}
            </div>
          )}

          <Button
            size="lg"
            className="min-h-[48px] w-full"
            disabled={quoteExpired || orderMutation.isPending}
            onClick={() => orderMutation.mutate()}
          >
            {orderMutation.isPending ? 'Creating order…' : 'Create order & proceed to mock payment'}
          </Button>
        </Card>
      )}
    </div>
  );
}
