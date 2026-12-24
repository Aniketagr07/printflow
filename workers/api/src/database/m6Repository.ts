/**
 * Parameterized D1 repository for PrintFlow M6:
 *   student_access_tokens, document_processing_jobs, and active station lookup.
 */

import type { StationRow } from './m4Repository';

export type DocProcJobStatus = 'QUEUED' | 'LEASED' | 'VALIDATED' | 'REJECTED' | 'FAILED';

export interface StudentAccessTokenRow {
  id: string;
  order_id: string;
  shop_id: string;
  token_hash: string;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DocumentProcessingJobRow {
  id: string;
  document_id: string;
  shop_id: string;
  document_sha256: string;
  status: DocProcJobStatus;
  claimed_by_station_id: string | null;
  lease_token_hash: string | null;
  lease_expires_at: string | null;
  attempt_count: number;
  result_hash: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export class M6Repository {
  constructor(private readonly db: D1Database) {}

  async createStudentOrderToken(input: {
    id: string;
    orderId: string;
    shopId: string;
    tokenHash: string;
    expiresAt: string;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO student_access_tokens (
          id, order_id, shop_id, token_hash, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.orderId,
        input.shopId,
        input.tokenHash,
        input.expiresAt,
        input.nowIso,
        input.nowIso,
      )
      .run();
  }

  async getStudentOrderToken(orderId: string): Promise<StudentAccessTokenRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM student_access_tokens WHERE order_id = ? LIMIT 1`)
      .bind(orderId)
      .first<StudentAccessTokenRow>();
    return row ?? null;
  }

  async revokeStudentOrderToken(orderId: string, nowIso: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE student_access_tokens
         SET revoked_at = ?, updated_at = ?
         WHERE order_id = ? AND revoked_at IS NULL`,
      )
      .bind(nowIso, nowIso, orderId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async enqueueDocumentProcessingJob(input: {
    id: string;
    documentId: string;
    shopId: string;
    documentSha256: string;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO document_processing_jobs (
          id, document_id, shop_id, document_sha256, status,
          attempt_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'QUEUED', 0, ?, ?)`,
      )
      .bind(
        input.id,
        input.documentId,
        input.shopId,
        input.documentSha256.toLowerCase(),
        input.nowIso,
        input.nowIso,
      )
      .run();
  }

  async getProcessingJobByDocumentId(
    documentId: string,
  ): Promise<DocumentProcessingJobRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM document_processing_jobs WHERE document_id = ? LIMIT 1`)
      .bind(documentId)
      .first<DocumentProcessingJobRow>();
    return row ?? null;
  }

  async reclaimExpiredProcessingLeases(nowIso: string): Promise<number> {
    const res = await this.db
      .prepare(
        `UPDATE document_processing_jobs
         SET status = 'QUEUED',
             claimed_by_station_id = NULL,
             lease_token_hash = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE status = 'LEASED'
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= ?`,
      )
      .bind(nowIso, nowIso)
      .run();
    return res.meta?.changes ?? 0;
  }

  async claimNextProcessingJob(input: {
    stationId: string;
    shopId: string;
    leaseTokenHash: string;
    leaseExpiresAt: string;
    nowIso: string;
  }): Promise<DocumentProcessingJobRow | null> {
    const candidate = await this.db
      .prepare(
        `SELECT id FROM document_processing_jobs
         WHERE shop_id = ? AND status = 'QUEUED'
         ORDER BY created_at ASC
         LIMIT 1`,
      )
      .bind(input.shopId)
      .first<{ id: string }>();

    if (!candidate) return null;

    const res = await this.db
      .prepare(
        `UPDATE document_processing_jobs
         SET status = 'LEASED',
             claimed_by_station_id = ?,
             lease_token_hash = ?,
             lease_expires_at = ?,
             attempt_count = attempt_count + 1,
             updated_at = ?
         WHERE id = ? AND shop_id = ? AND status = 'QUEUED'`,
      )
      .bind(
        input.stationId,
        input.leaseTokenHash,
        input.leaseExpiresAt,
        input.nowIso,
        candidate.id,
        input.shopId,
      )
      .run();

    if ((res.meta?.changes ?? 0) !== 1) return null;

    const row = await this.db
      .prepare(`SELECT * FROM document_processing_jobs WHERE id = ? LIMIT 1`)
      .bind(candidate.id)
      .first<DocumentProcessingJobRow>();
    return row ?? null;
  }

  async completeProcessingJob(input: {
    jobId: string;
    stationId: string;
    status: 'VALIDATED' | 'REJECTED' | 'FAILED';
    resultHash: string;
    errorCode?: string | null;
    errorMessage?: string | null;
    nowIso: string;
  }): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE document_processing_jobs
         SET status = ?,
             result_hash = ?,
             error_code = ?,
             error_message = ?,
             lease_token_hash = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?
           AND claimed_by_station_id = ?
           AND status = 'LEASED'`,
      )
      .bind(
        input.status,
        input.resultHash,
        input.errorCode ?? null,
        input.errorMessage ?? null,
        input.nowIso,
        input.jobId,
        input.stationId,
      )
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async findFirstActiveStationForShop(shopId: string): Promise<StationRow | null> {
    const row = await this.db
      .prepare(
        `SELECT * FROM stations
         WHERE shop_id = ? AND status = 'ACTIVE'
         ORDER BY enrolled_at ASC
         LIMIT 1`,
      )
      .bind(shopId)
      .first<StationRow>();
    return row ?? null;
  }
}
