import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  ApiError,
  deliverMockWebhook,
  getOrder,
  initiateMockPayment,
  logoutOrderSession,
  type MockPaymentScenario,
} from '../api';
import { Button, Card, StatusBadge, StepIndicator } from '../components/ui';
import { usePrintFlow } from '../context/PrintFlowContext';
import { formatPaiseToInr } from '../lib/format';
import { mapOrderStatus, mapPrintJobStatus } from '../lib/statusMap';

export function OrderTrackingPage() {
  const { orderId = '' } = useParams();
  const queryClient = useQueryClient();
  const { shop, orderAccessToken, resetWorkflow } = usePrintFlow();
  const [simMessage, setSimMessage] = useState<string | null>(null);

  const orderQuery = useQuery({
    queryKey: ['order', orderId],
    enabled: Boolean(orderId),
    queryFn: ({ signal }) => getOrder(orderId, orderAccessToken, shop?.code, signal),
    refetchInterval: (query) => {
      const ord = query.state.data?.order;
      if (!ord) return 4000;
      const orderDone = mapOrderStatus(ord.status).isTerminal;
      const printDone = ord.printJob
        ? mapPrintJobStatus(ord.printJob.status).isTerminal
        : ord.status !== 'PAID';
      return orderDone && printDone ? false : 3000;
    },
    retry: (failureCount, err) => {
      if (err instanceof ApiError && [401, 403, 404, 410].includes(err.status)) return false;
      return failureCount < 1;
    },
  });

  const simulateMutation = useMutation({
    mutationFn: async (scenario: MockPaymentScenario) => {
      const init = await initiateMockPayment(orderId, scenario, orderAccessToken);
      const webhookRes = await deliverMockWebhook(init.localWebhookEnvelope);
      return { scenario, webhookRes };
    },
    onSuccess: ({ scenario }) => {
      setSimMessage(
        scenario === 'SUCCEEDED'
          ? 'Simulated payment webhook verified by backend (NOT real money).'
          : scenario === 'PENDING'
            ? 'Simulated pending payment recorded; order remains awaiting payment.'
            : 'Simulated failed payment recorded; no print job released.',
      );
      void queryClient.invalidateQueries({ queryKey: ['order', orderId] });
    },
    onError: (err) => {
      setSimMessage(
        err instanceof ApiError ? err.message : 'Mock payment simulation failed.',
      );
    },
  });

  const logoutMutation = useMutation({
    mutationFn: () => logoutOrderSession(orderId, orderAccessToken),
    onSuccess: () => {
      resetWorkflow();
      queryClient.removeQueries({ queryKey: ['order', orderId] });
      setSimMessage('Order session signed out and access credential revoked.');
    },
  });

  if (orderQuery.isLoading) {
    return (
      <div className="flex flex-col items-center gap-3 py-16 text-slate-600">
        <Loader2 className="h-6 w-6 animate-spin text-indigo-600" aria-hidden="true" />
        <p className="text-sm">Loading order status…</p>
      </div>
    );
  }

  if (orderQuery.isError || !orderQuery.data) {
    const apiErr = orderQuery.error instanceof ApiError ? orderQuery.error : null;
    const isAuthError = apiErr && (apiErr.status === 401 || apiErr.status === 403 || apiErr.status === 410);
    return (
      <Card className="flex flex-col items-center gap-3 p-6 text-center">
        {isAuthError ? (
          <ShieldCheck className="h-8 w-8 text-amber-600" aria-hidden="true" />
        ) : (
          <AlertCircle className="h-8 w-8 text-red-500" aria-hidden="true" />
        )}
        <h1 className="text-lg font-semibold text-slate-900">
          {apiErr?.status === 410
            ? 'Order access expired'
            : isAuthError
              ? 'Authorization required'
              : 'Order not found'}
        </h1>
        <p className="text-sm text-slate-600">
          {apiErr
            ? apiErr.message
            : 'Unable to retrieve this order. Orders cannot be viewed using an order ID alone.'}
        </p>
        <Link to="/">
          <Button>Start a new print order</Button>
        </Link>
      </Card>
    );
  }

  const order = orderQuery.data.order;
  const mapped = mapOrderStatus(order.status);
  const canPay = order.status === 'AWAITING_PAYMENT' || order.status === 'CREATED';

  return (
    <div className="flex flex-col gap-5 sm:gap-6">
      <StepIndicator currentStep={canPay ? 3 : 4} />

      <Card className="flex flex-col gap-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
              Order reference
            </p>
            <h1 className="font-mono text-base font-bold text-slate-900 sm:text-lg">
              {order.orderId}
            </h1>
          </div>
          <StatusBadge tone={mapped.tone}>{mapped.label}</StatusBadge>
        </div>

        <p className="text-sm text-slate-600">{mapped.description}</p>

        <dl className="grid grid-cols-2 gap-y-2 border-t border-slate-100 pt-4 text-sm">
          <dt className="text-slate-500">Shop</dt>
          <dd className="text-right font-mono text-slate-900">{shop?.code ?? order.shopId}</dd>
          <dt className="text-slate-500">Pages × Copies</dt>
          <dd className="text-right text-slate-900">
            {order.pricingSnapshot.verifiedPageCount} × {order.pricingSnapshot.copies}
          </dd>
          <dt className="text-slate-500">Mode</dt>
          <dd className="text-right text-slate-900">
            A4 · {order.pricingSnapshot.colorMode === 'color' ? 'Colour' : 'B&W'} ·{' '}
            {order.pricingSnapshot.duplex ? 'Double-sided' : 'Single-sided'}
          </dd>
          <dt className="text-slate-500">Total amount</dt>
          <dd className="text-right font-mono font-bold text-slate-900">
            {formatPaiseToInr(order.totalAmountPaise)}
          </dd>
          <dt className="text-slate-500">Last updated</dt>
          <dd className="text-right text-xs text-slate-600">
            {new Date(order.updatedAt).toLocaleTimeString()}
          </dd>
        </dl>
      </Card>

      {/* Separate Print Job Status Card (M6-D) */}
      {order.status === 'PAID' && (
        <Card className="flex flex-col gap-3 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-900">Print status</h2>
            {order.printJob ? (
              <StatusBadge tone={mapPrintJobStatus(order.printJob.status).tone}>
                {mapPrintJobStatus(order.printJob.status).label}
              </StatusBadge>
            ) : (
              <StatusBadge tone="amber">Waiting for shop station</StatusBadge>
            )}
          </div>
          <p className="text-xs text-slate-600">
            {order.printJob
              ? mapPrintJobStatus(order.printJob.status).description
              : 'Payment is confirmed, and your order is waiting for an active shop station to receive the job.'}
          </p>
          {order.printJob?.spoolerJobId && (
            <p className="font-mono text-[11px] text-slate-500">
              Spooler ref: {order.printJob.spoolerJobId}
            </p>
          )}
        </Card>
      )}

      {/* Simulated Mock Checkout */}
      {canPay && (
        <Card className="flex flex-col gap-4 border-amber-200 bg-amber-50/40 p-4 sm:p-5">
          <div className="flex items-start gap-2.5">
            <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" aria-hidden="true" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Simulated Mock Payment (DEMO ONLY)
              </h2>
              <p className="text-xs text-slate-600">
                No real UPI, card, or money is used. The backend verifies its own
                HMAC-SHA256 simulated webhook before confirming payment.
              </p>
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-3">
            <Button
              className="min-h-[44px]"
              disabled={simulateMutation.isPending}
              onClick={() => simulateMutation.mutate('SUCCEEDED')}
            >
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              Simulate Success
            </Button>
            <Button
              variant="secondary"
              className="min-h-[44px]"
              disabled={simulateMutation.isPending}
              onClick={() => simulateMutation.mutate('PENDING')}
            >
              <Clock className="h-4 w-4" aria-hidden="true" />
              Simulate Pending
            </Button>
            <Button
              variant="secondary"
              className="min-h-[44px] border-red-200 text-red-700 hover:bg-red-50"
              disabled={simulateMutation.isPending}
              onClick={() => simulateMutation.mutate('FAILED')}
            >
              <XCircle className="h-4 w-4" aria-hidden="true" />
              Simulate Failure
            </Button>
          </div>
        </Card>
      )}

      {simMessage && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-xs text-indigo-900"
        >
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600" aria-hidden="true" />
          <span>{simMessage}</span>
        </div>
      )}

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          variant="secondary"
          className="min-h-[44px] flex-1"
          onClick={() => orderQuery.refetch()}
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          Refresh status
        </Button>
        <Button
          variant="secondary"
          className="min-h-[44px] flex-1"
          disabled={logoutMutation.isPending}
          onClick={() => logoutMutation.mutate()}
        >
          <ShieldCheck className="h-4 w-4" aria-hidden="true" />
          Sign out of order
        </Button>
        <Link to="/" className="flex-1" onClick={resetWorkflow}>
          <Button variant="ghost" className="min-h-[44px] w-full">
            Print another document
          </Button>
        </Link>
      </div>
    </div>
  );
}
