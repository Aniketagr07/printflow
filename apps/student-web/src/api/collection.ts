import { requestJson } from './client';

export interface CollectionInfo {
  collectionSessionId: string;
  orderId: string;
  shopId: string;
  printJobId: string;
  compartmentId: string;
  compartmentLabel: string;
  lockerBankId: string;
  compartmentStatus: string | null;
  doorState: string | null;
  completionMode: 'SIMULATED';
  status: string;
  tokenConsumedAt: string | null;
  unlockedAt: string | null;
  doorOpenedAt: string | null;
  doorClosedAt: string | null;
  collectedAt: string | null;
  revokedAt: string | null;
  expiresAt: string;
  simulationNotice: string;
}

export interface CollectionResponse {
  collection: CollectionInfo;
  collectionToken?: string;
  qrPayload?: string;
  idempotentReplay?: boolean;
  alreadyCollected?: boolean;
  requestId: string;
}

export function createCollectionSession(
  orderId: string,
  orderAccessToken?: string | null,
): Promise<CollectionResponse> {
  return requestJson<CollectionResponse>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/collection`,
    {
      method: 'POST',
      headers: {
        ...(orderAccessToken ? { Authorization: `Bearer ${orderAccessToken}` } : {}),
      },
    },
  );
}

export function getCollectionStatus(
  orderId: string,
  orderAccessToken?: string | null,
): Promise<CollectionResponse> {
  return requestJson<CollectionResponse>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/collection`,
    {
      headers: {
        ...(orderAccessToken ? { Authorization: `Bearer ${orderAccessToken}` } : {}),
      },
    },
  );
}

export function confirmOrderCollection(
  orderId: string,
  orderAccessToken?: string | null,
): Promise<CollectionResponse> {
  return requestJson<CollectionResponse>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/collection/confirm`,
    {
      method: 'POST',
      headers: {
        ...(orderAccessToken ? { Authorization: `Bearer ${orderAccessToken}` } : {}),
      },
    },
  );
}

export function reissueCollectionToken(
  orderId: string,
  orderAccessToken?: string | null,
): Promise<CollectionResponse & { reissued?: boolean }> {
  return requestJson<CollectionResponse & { reissued?: boolean }>(
    `/api/v1/orders/${encodeURIComponent(orderId)}/collection/reissue`,
    {
      method: 'POST',
      headers: {
        ...(orderAccessToken ? { Authorization: `Bearer ${orderAccessToken}` } : {}),
      },
    },
  );
}

export function unlockSimulatedLocker(input: {
  shopId: string;
  collectionToken: string;
}): Promise<{ unlocked: boolean; compartmentId: string; collection: CollectionInfo | null }> {
  return requestJson('/api/v1/collection/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}
