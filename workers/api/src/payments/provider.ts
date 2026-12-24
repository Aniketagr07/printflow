/**
 * PaymentProvider abstraction & local-only MockPaymentProvider (M3).
 *
 * ZERO-COST POLICY NOTICE:
 * - MockPaymentProvider is strictly SIMULATED (`isSimulated = true`).
 * - Simulated payments NEVER represent real money received.
 * - Real payment gateways (e.g., Razorpay/UPI) are NOT integrated in M3.
 */

import { generateId, timingSafeEqualHex } from '../security/crypto';

export type MockPaymentScenario = 'SUCCEEDED' | 'FAILED' | 'PENDING';

export interface CreatePaymentAttemptInput {
  orderId: string;
  shopId: string;
  amountPaise: number;
  currency: string;
}

export interface ProviderPaymentResult {
  provider: string;
  providerReference: string;
  amountPaise: number;
  currency: string;
  isSimulated: boolean;
}

export interface MockWebhookPayload {
  eventId: string;
  eventType: 'payment.succeeded' | 'payment.failed' | 'payment.pending';
  provider: 'mock';
  isSimulated: true;
  providerReference: string;
  orderId: string;
  amountPaise: number;
  currency: string;
  occurredAt: string;
}

export interface PaymentProvider {
  readonly name: string;
  readonly isSimulated: boolean;
  createPaymentIntent(input: CreatePaymentAttemptInput): ProviderPaymentResult;
  signWebhookBody(rawBody: string, secret: string): Promise<string>;
  verifyWebhookSignature(rawBody: string, signatureHex: string, secret: string): Promise<boolean>;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function computeHmacSha256Hex(rawBody: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody));
  return bytesToHex(new Uint8Array(sig));
}

export class MockPaymentProvider implements PaymentProvider {
  readonly name = 'mock' as const;
  readonly isSimulated = true as const;

  createPaymentIntent(input: CreatePaymentAttemptInput): ProviderPaymentResult {
    return {
      provider: this.name,
      providerReference: generateId('mockpay'),
      amountPaise: input.amountPaise,
      currency: input.currency,
      isSimulated: true,
    };
  }

  async signWebhookBody(rawBody: string, secret: string): Promise<string> {
    return computeHmacSha256Hex(rawBody, secret);
  }

  async verifyWebhookSignature(
    rawBody: string,
    signatureHex: string,
    secret: string,
  ): Promise<boolean> {
    if (!signatureHex || !secret) return false;
    const expected = await computeHmacSha256Hex(rawBody, secret);
    return timingSafeEqualHex(expected, signatureHex.trim().toLowerCase());
  }

  buildMockWebhookPayload(params: {
    scenario: MockPaymentScenario;
    providerReference: string;
    orderId: string;
    amountPaise: number;
    currency: string;
    eventId?: string;
  }): MockWebhookPayload {
    const eventType =
      params.scenario === 'SUCCEEDED'
        ? 'payment.succeeded'
        : params.scenario === 'FAILED'
          ? 'payment.failed'
          : 'payment.pending';

    return {
      eventId: params.eventId ?? generateId('evt_mock'),
      eventType,
      provider: 'mock',
      isSimulated: true,
      providerReference: params.providerReference,
      orderId: params.orderId,
      amountPaise: params.amountPaise,
      currency: params.currency,
      occurredAt: new Date().toISOString(),
    };
  }
}
