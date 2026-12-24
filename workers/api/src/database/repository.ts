/**
 * Parameterized D1 (SQLite) repository for PrintFlow M2.
 *
 * Security & Integrity invariants:
 * - Every query uses bound parameters (`?`); never interpolates untrusted input.
 * - Upload session state transitions use conditional `UPDATE ... WHERE status = ?`.
 * - Raw bearer upload tokens and document bytes are NEVER stored or logged.
 */

import { generateId } from '../security/crypto';

export type UploadSessionStatus =
  | 'CREATED'
  | 'UPLOADING'
  | 'UPLOADED'
  | 'VALIDATING'
  | 'READY'
  | 'REJECTED'
  | 'EXPIRED'
  | 'DELETED';

export const VALID_UPLOAD_TRANSITIONS: Readonly<
  Record<UploadSessionStatus, ReadonlySet<UploadSessionStatus>>
> = {
  CREATED: new Set(['UPLOADING', 'EXPIRED', 'DELETED']),
  UPLOADING: new Set(['UPLOADED', 'REJECTED', 'EXPIRED', 'DELETED']),
  UPLOADED: new Set(['VALIDATING', 'EXPIRED', 'DELETED']),
  VALIDATING: new Set(['READY', 'REJECTED', 'DELETED']),
  READY: new Set(['DELETED']),
  REJECTED: new Set(['DELETED']),
  EXPIRED: new Set(['DELETED']),
  DELETED: new Set(),
};

export interface ShopRow {
  id: string;
  code: string;
  name: string;
  status: string;
  currency: string;
  created_at: string;
  updated_at: string;
}

export interface UploadSessionRow {
  id: string;
  shop_id: string;
  document_id: string;
  token_hash: string;
  status: UploadSessionStatus;
  expected_size_bytes: number;
  expected_mime_type: string;
  display_name: string;
  object_key: string;
  actual_size_bytes: number | null;
  detected_mime_type: string | null;
  sha256_hex: string | null;
  expires_at: string;
  uploaded_at: string | null;
  completed_at: string | null;
  preflight_at: string | null;
  deleted_at: string | null;
  rejection_code: string | null;
  rejection_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateSessionInput {
  sessionId: string;
  documentId: string;
  shopId: string;
  tokenHash: string;
  expectedSizeBytes: number;
  expectedMimeType: string;
  displayName: string;
  objectKey: string;
  expiresAt: string;
  retentionExpiresAt: string;
  nowIso: string;
}

export interface AuditLogInput {
  shopId: string | null;
  actorType: 'STUDENT' | 'SYSTEM' | 'AGENT' | 'OPERATOR';
  actorId?: string | null;
  eventType: string;
  resourceType: string;
  resourceId: string;
  requestId?: string | null;
  outcome: 'SUCCESS' | 'DENIED' | 'FAILED';
  metadata?: Record<string, unknown>;
}

export class PrintFlowRepository {
  constructor(private readonly db: D1Database) {}

  async checkHealth(): Promise<boolean> {
    const row = await this.db.prepare('SELECT 1 AS ok').first<{ ok: number }>();
    return row?.ok === 1;
  }

  async findActiveShop(shopCodeOrId: string): Promise<ShopRow | null> {
    const clean = shopCodeOrId.trim();
    const row = await this.db
      .prepare(
        `SELECT id, code, name, status, currency, created_at, updated_at
         FROM shops
         WHERE (id = ? OR UPPER(code) = UPPER(?)) AND status = 'ACTIVE'
         LIMIT 1`,
      )
      .bind(clean, clean)
      .first<ShopRow>();
    return row ?? null;
  }

  async createUploadSession(input: CreateSessionInput): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO upload_sessions (
            id, shop_id, document_id, token_hash, status,
            expected_size_bytes, expected_mime_type, display_name, object_key,
            expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'CREATED', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.sessionId,
          input.shopId,
          input.documentId,
          input.tokenHash,
          input.expectedSizeBytes,
          input.expectedMimeType,
          input.displayName,
          input.objectKey,
          input.expiresAt,
          input.nowIso,
          input.nowIso,
        ),
      this.db
        .prepare(
          `INSERT INTO documents (
            id, shop_id, upload_session_id, object_key, display_name,
            expected_mime_type, size_bytes, status, page_count,
            retention_expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, 'UPLOADING', NULL, ?, ?, ?)`,
        )
        .bind(
          input.documentId,
          input.shopId,
          input.sessionId,
          input.objectKey,
          input.displayName,
          input.expectedMimeType,
          input.retentionExpiresAt,
          input.nowIso,
          input.nowIso,
        ),
    ]);
  }

  async getUploadSession(sessionId: string): Promise<UploadSessionRow | null> {
    const row = await this.db
      .prepare(
        `SELECT
          id, shop_id, document_id, token_hash, status,
          expected_size_bytes, expected_mime_type, display_name, object_key,
          actual_size_bytes, detected_mime_type, sha256_hex, expires_at,
          uploaded_at, completed_at, preflight_at, deleted_at,
          rejection_code, rejection_message, created_at, updated_at
         FROM upload_sessions
         WHERE id = ?
         LIMIT 1`,
      )
      .bind(sessionId)
      .first<UploadSessionRow>();
    return row ?? null;
  }

  async transitionStatus(
    sessionId: string,
    fromStatus: UploadSessionStatus,
    toStatus: UploadSessionStatus,
    nowIso: string,
  ): Promise<boolean> {
    if (!VALID_UPLOAD_TRANSITIONS[fromStatus].has(toStatus)) {
      return false;
    }
    const res = await this.db
      .prepare(
        `UPDATE upload_sessions
         SET status = ?, updated_at = ?
         WHERE id = ? AND status = ?`,
      )
      .bind(toStatus, nowIso, sessionId, fromStatus)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async recordUploadedObject(
    sessionId: string,
    documentId: string,
    params: {
      actualSizeBytes: number;
      detectedMimeType: string;
      sha256Hex: string;
      nowIso: string;
    },
  ): Promise<boolean> {
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE upload_sessions
           SET status = 'UPLOADED',
               actual_size_bytes = ?,
               detected_mime_type = ?,
               sha256_hex = ?,
               uploaded_at = ?,
               updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`,
        )
        .bind(
          params.actualSizeBytes,
          params.detectedMimeType,
          params.sha256Hex,
          params.nowIso,
          params.nowIso,
          sessionId,
        ),
      this.db
        .prepare(
          `UPDATE documents
           SET size_bytes = ?,
               detected_mime_type = ?,
               sha256_hex = ?,
               status = 'UPLOADED',
               updated_at = ?
           WHERE id = ? AND status = 'UPLOADING'`,
        )
        .bind(
          params.actualSizeBytes,
          params.detectedMimeType,
          params.sha256Hex,
          params.nowIso,
          documentId,
        ),
    ]);
    return (results[0]?.meta?.changes ?? 0) === 1;
  }

  async markUploadCompleted(sessionId: string, nowIso: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE upload_sessions
         SET completed_at = COALESCE(completed_at, ?),
             updated_at = ?
         WHERE id = ? AND status IN ('UPLOADED', 'VALIDATING', 'READY')`,
      )
      .bind(nowIso, nowIso, sessionId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async recordPreflightOutcome(
    sessionId: string,
    documentId: string,
    params: {
      status: 'READY' | 'REJECTED';
      detectedMimeType: string | null;
      actualSizeBytes: number | null;
      rejectionCode?: string | null;
      rejectionMessage?: string | null;
      preflightResultJson: string;
      nowIso: string;
    },
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE upload_sessions
           SET status = ?,
               detected_mime_type = COALESCE(?, detected_mime_type),
               actual_size_bytes = COALESCE(?, actual_size_bytes),
               rejection_code = ?,
               rejection_message = ?,
               preflight_at = ?,
               updated_at = ?
           WHERE id = ? AND status = 'VALIDATING'`,
        )
        .bind(
          params.status,
          params.detectedMimeType,
          params.actualSizeBytes,
          params.rejectionCode ?? null,
          params.rejectionMessage ?? null,
          params.nowIso,
          params.nowIso,
          sessionId,
        ),
      this.db
        .prepare(
          `UPDATE documents
           SET status = ?,
               detected_mime_type = COALESCE(?, detected_mime_type),
               size_bytes = COALESCE(?, size_bytes),
               preflight_result_json = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          params.status,
          params.detectedMimeType,
          params.actualSizeBytes,
          params.preflightResultJson,
          params.nowIso,
          documentId,
        ),
    ]);
  }

  async markSessionDeleted(
    sessionId: string,
    documentId: string,
    nowIso: string,
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE upload_sessions
           SET status = 'DELETED', deleted_at = ?, updated_at = ?
           WHERE id = ? AND status != 'DELETED'`,
        )
        .bind(nowIso, nowIso, sessionId),
      this.db
        .prepare(
          `UPDATE documents
           SET status = 'DELETED', deleted_at = ?, updated_at = ?
           WHERE id = ? AND status != 'DELETED'`,
        )
        .bind(nowIso, nowIso, documentId),
    ]);
  }

  async markSessionRejected(
    sessionId: string,
    documentId: string,
    code: string,
    message: string,
    nowIso: string,
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE upload_sessions
           SET status = 'REJECTED',
               rejection_code = ?,
               rejection_message = ?,
               updated_at = ?
           WHERE id = ? AND status IN ('CREATED', 'UPLOADING', 'UPLOADED', 'VALIDATING')`,
        )
        .bind(code, message, nowIso, sessionId),
      this.db
        .prepare(
          `UPDATE documents
           SET status = 'REJECTED', updated_at = ?
           WHERE id = ? AND status IN ('UPLOADING', 'UPLOADED', 'VALIDATING')`,
        )
        .bind(nowIso, documentId),
    ]);
  }

  async markExpiredSessions(nowIso: string): Promise<string[]> {
    const expired = await this.db
      .prepare(
        `SELECT id, object_key FROM upload_sessions
         WHERE status IN ('CREATED', 'UPLOADING', 'UPLOADED')
           AND expires_at <= ?`,
      )
      .bind(nowIso)
      .all<{ id: string; object_key: string }>();

    const rows = expired.results ?? [];
    if (rows.length === 0) return [];

    await this.db
      .prepare(
        `UPDATE upload_sessions
         SET status = 'EXPIRED', updated_at = ?
         WHERE status IN ('CREATED', 'UPLOADING', 'UPLOADED')
           AND expires_at <= ?`,
      )
      .bind(nowIso, nowIso)
      .run();

    return rows.map((r) => r.object_key);
  }

  async appendAuditLog(input: AuditLogInput): Promise<void> {
    const id = generateId('aud');
    const nowIso = new Date().toISOString();
    const metadataJson = JSON.stringify(input.metadata ?? {});
    await this.db
      .prepare(
        `INSERT INTO audit_logs (
          id, shop_id, actor_type, actor_id, event_type,
          resource_type, resource_id, request_id, outcome,
          metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.shopId,
        input.actorType,
        input.actorId ?? null,
        input.eventType,
        input.resourceType,
        input.resourceId,
        input.requestId ?? null,
        input.outcome,
        metadataJson,
        nowIso,
      )
      .run();
  }
}
