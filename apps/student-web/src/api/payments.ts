import { requestJson } from './client';
import type { OrderInfo } from './orders';

export type MockPaymentScenario = 'SUCCEEDED' | 'FAILED' | 'PENDING';

export interface InitiateMockPaymentResponse {
  paymentAttempt: {
    paymentAttemptId: string;
    orderId: string;
    provider: 'mock';
    providerReference: string;
    amountPaise: number;
    currency: string;
    status: string;
    isSimulated: true;
  };
  simulatedNotice: string;
  localWebhookEnvelope: {
    path: string;
    signatureHeader: string;
    signature: string;
    rawBody: string;
  };
  requestId: string;
}

export interface MockWebhookResponse {
  received: boolean;
  idempotentReplay: boolean;
  eventId: string;
  order?: OrderInfo;
  paymentAttemptStatus?: string;
  isSimulated?: boolean;
  printDispatched?: boolean;
  requestId: string;
}

/**
 * Initiates a strictly SIMULATED payment attempt (no real money, no secrets in browser).
 */
export function initiateMockPayment(
  orderId: string,
  scenario: MockPaymentScenario,
  orderAccessToken?: string | null,
): Promise<InitiateMockPaymentResponse> {
  return requestJson<InitiateMockPaymentResponse>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/mock-payment`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(orderAccessToken ? { Authorization: `Bearer ${orderAccessToken}` } : {}),
      },
      body: JSON.stringify({ scenario }),
    },
  );
}

/**
 * Delivers the backend-signed simulated webhook envelope so ONLY server-side
 * HMAC verification transitions the order state.
 */
export function deliverMockWebhook(
  envelope: InitiateMockPaymentResponse['localWebhookEnvelope'],
): Promise<MockWebhookResponse> {
  return requestJson<MockWebhookResponse>(envelope.path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [envelope.signatureHeader]: envelope.signature,
    },
    body: envelope.rawBody,
  });
}
