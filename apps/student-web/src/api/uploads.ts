import { ApiError, getApiBaseUrl, requestJson } from './client';

export interface CreateUploadSessionResponse {
  sessionId: string;
  documentId: string;
  shopId: string;
  status: string;
  uploadMethod: 'PUT';
  uploadPath: string;
  uploadToken: string;
  expiresAt: string;
  maxUploadBytes: number;
  requestId: string;
}

export interface UploadSessionInfo {
  sessionId: string;
  documentId: string;
  shopId: string;
  status: string;
  displayName: string;
  expectedMimeType: string;
  expectedSizeBytes: number;
  actualSizeBytes: number | null;
  detectedMimeType: string | null;
  sha256: string | null;
  expiresAt: string;
  rejectionCode: string | null;
  rejectionMessage: string | null;
}

export interface UploadMutationResponse {
  session: UploadSessionInfo;
  idempotentReplay?: boolean;
  requestId: string;
}

export interface PreflightResponse {
  session: UploadSessionInfo;
  preflight: {
    passed: boolean;
    screeningOnly: boolean;
    readyToPrint: boolean;
    pageCount: number | null;
    note?: string;
    rejectionCode?: string | null;
    rejectionMessage?: string | null;
  };
  requestId: string;
}

export function createUploadSession(input: {
  shopId: string;
  fileName: string;
  mimeType: 'application/pdf';
  expectedSizeBytes: number;
}): Promise<CreateUploadSessionResponse> {
  return requestJson<CreateUploadSessionResponse>('/api/v1/upload-sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

/**
 * Worker-mediated PDF upload via XMLHttpRequest to expose real upload progress
 * and clean cancellation support on mobile browsers.
 */
export function uploadPdfWithProgress(params: {
  uploadPath: string;
  uploadToken: string;
  shopId: string;
  file: File;
  onProgress: (percent: number) => void;
  signal?: AbortSignal;
}): Promise<UploadMutationResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${getApiBaseUrl()}${params.uploadPath}`, true);
    xhr.setRequestHeader('Authorization', `Bearer ${params.uploadToken}`);
    xhr.setRequestHeader('Content-Type', 'application/pdf');
    xhr.setRequestHeader('X-Shop-Id', params.shopId);

    const onAbort = () => xhr.abort();
    params.signal?.addEventListener('abort', onAbort, { once: true });

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
        params.onProgress(pct);
      }
    };

    xhr.onload = () => {
      params.signal?.removeEventListener('abort', onAbort);
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(xhr.responseText);
      } catch {
        parsed = null;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        params.onProgress(100);
        resolve(parsed as UploadMutationResponse);
        return;
      }

      const errObj =
        parsed &&
        typeof parsed === 'object' &&
        'error' in parsed &&
        parsed.error &&
        typeof parsed.error === 'object'
          ? (parsed.error as { code?: string; message?: string; requestId?: string })
          : undefined;
      reject(
        new ApiError(
          errObj?.message ?? `Upload failed with status ${xhr.status}`,
          xhr.status,
          errObj?.code ?? 'UPLOAD_FAILED',
          errObj?.requestId,
        ),
      );
    };

    xhr.onerror = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(new ApiError('Network error during PDF upload.', 0, 'NETWORK_ERROR'));
    };

    xhr.onabort = () => {
      params.signal?.removeEventListener('abort', onAbort);
      reject(new ApiError('Upload cancelled.', 0, 'ABORTED'));
    };

    xhr.send(params.file);
  });
}

export function completeUpload(
  sessionId: string,
  uploadToken: string,
  shopId: string,
): Promise<UploadMutationResponse> {
  return requestJson<UploadMutationResponse>(
    `/api/v1/upload-sessions/${encodeURIComponent(sessionId)}/complete`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${uploadToken}`,
        'X-Shop-Id': shopId,
      },
    },
  );
}

export function preflightUpload(
  sessionId: string,
  uploadToken: string,
  shopId: string,
): Promise<PreflightResponse> {
  return requestJson<PreflightResponse>(
    `/api/v1/upload-sessions/${encodeURIComponent(sessionId)}/preflight`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${uploadToken}`,
        'X-Shop-Id': shopId,
      },
    },
  );
}

export function deleteUploadSession(
  sessionId: string,
  uploadToken: string,
  shopId: string,
): Promise<UploadMutationResponse> {
  return requestJson<UploadMutationResponse>(
    `/api/v1/upload-sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${uploadToken}`,
        'X-Shop-Id': shopId,
      },
    },
  );
}
