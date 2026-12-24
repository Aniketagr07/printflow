import { requestJson } from './client';

export interface DocumentProcessingInfo {
  id: string;
  documentId: string;
  shopId: string;
  documentSha256: string;
  status: 'VALIDATED' | 'REJECTED' | 'PROCESSING_FAILED';
  processorName: string;
  pageCount: number | null;
  isEncrypted: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  processedAt: string;
}

export interface DocumentProcessingResponse {
  processing: DocumentProcessingInfo;
  requestId: string;
}

export function getDocumentProcessing(
  documentId: string,
  uploadToken: string,
  signal?: AbortSignal,
): Promise<DocumentProcessingResponse> {
  return requestJson<DocumentProcessingResponse>(
    `/api/v1/documents/${encodeURIComponent(documentId)}/processing`,
    {
      signal,
      headers: {
        Authorization: `Bearer ${uploadToken}`,
      },
    },
  );
}
