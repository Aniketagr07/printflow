/**
 * Parameterized D1 repository for PrintFlow M4:
 *   stations, agent_request_nonces, print_jobs, print_job_events, agent_download_tokens.
 */

import { generateId } from '../security/crypto';

export type StationStatus = 'ACTIVE' | 'REVOKED';

export type PrintJobStatus =
  | 'QUEUED'
  | 'LEASED'
  | 'ACKNOWLEDGED'
  | 'DOWNLOADING'
  | 'VALIDATING'
  | 'SUBMITTING'
  | 'SUBMITTED'
  | 'SPOOLING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNKNOWN'
  | 'RECONCILIATION_REQUIRED';

export const VALID_PRINT_JOB_TRANSITIONS: Readonly<
  Record<PrintJobStatus, ReadonlySet<PrintJobStatus>>
> = {
  QUEUED: new Set(['LEASED', 'CANCELLED']),
  LEASED: new Set(['ACKNOWLEDGED', 'QUEUED', 'FAILED', 'CANCELLED', 'RECONCILIATION_REQUIRED']),
  ACKNOWLEDGED: new Set(['DOWNLOADING', 'FAILED', 'CANCELLED', 'UNKNOWN', 'RECONCILIATION_REQUIRED']),
  DOWNLOADING: new Set(['VALIDATING', 'FAILED', 'CANCELLED', 'UNKNOWN', 'RECONCILIATION_REQUIRED']),
  VALIDATING: new Set(['SUBMITTING', 'FAILED', 'CANCELLED', 'UNKNOWN', 'RECONCILIATION_REQUIRED']),
  // After SUBMITTING begins, NEVER transition directly back to QUEUED without reconciliation!
  SUBMITTING: new Set(['SUBMITTED', 'FAILED', 'UNKNOWN', 'RECONCILIATION_REQUIRED']),
  SUBMITTED: new Set(['SPOOLING', 'COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN', 'RECONCILIATION_REQUIRED']),
  SPOOLING: new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'UNKNOWN', 'RECONCILIATION_REQUIRED']),
  UNKNOWN: new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'RECONCILIATION_REQUIRED', 'QUEUED']),
  RECONCILIATION_REQUIRED: new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'QUEUED']),
  COMPLETED: new Set(),
  FAILED: new Set(),
  CANCELLED: new Set(),
};

export interface StationRow {
  id: string;
  shop_id: string;
  name: string;
  credential_id: string;
  credential_hash: string;
  credential_ciphertext: string;
  status: StationStatus;
  enrolled_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  updated_at: string;
}

export interface PrintJobRow {
  id: string;
  order_id: string;
  shop_id: string;
  station_id: string;
  document_id: string;
  document_sha256: string;
  print_settings_json: string;
  status: PrintJobStatus;
  priority: number;
  attempt_count: number;
  lease_token_hash: string | null;
  lease_expires_at: string | null;
  spooler_job_id: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface PrintJobEventRow {
  id: string;
  job_id: string;
  previous_state: string | null;
  new_state: string;
  actor_type: 'SYSTEM' | 'AGENT' | 'OPERATOR';
  actor_id: string | null;
  metadata_json: string;
  created_at: string;
}

export interface DownloadTokenRow {
  id: string;
  job_id: string;
  station_id: string;
  token_hash: string;
  expires_at: string;
  used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export class M4Repository {
  constructor(private readonly db: D1Database) {}

  async createStation(input: {
    id: string;
    shopId: string;
    name: string;
    credentialId: string;
    credentialHash: string;
    credentialCiphertext: string;
    nowIso: string;
  }): Promise<StationRow> {
    await this.db
      .prepare(
        `INSERT INTO stations (
          id, shop_id, name, credential_id, credential_hash, credential_ciphertext,
          status, enrolled_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
      )
      .bind(
        input.id,
        input.shopId,
        input.name,
        input.credentialId,
        input.credentialHash,
        input.credentialCiphertext,
        input.nowIso,
        input.nowIso,
      )
      .run();

    const row = await this.getStationById(input.id);
    if (!row) throw new Error('Failed to load newly enrolled station.');
    return row;
  }

  async getStationById(stationId: string): Promise<StationRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM stations WHERE id = ? LIMIT 1`)
      .bind(stationId)
      .first<StationRow>();
    return row ?? null;
  }

  async rotateStationCredential(input: {
    stationId: string;
    credentialId: string;
    credentialHash: string;
    credentialCiphertext: string;
    nowIso: string;
  }): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE stations
         SET credential_id = ?,
             credential_hash = ?,
             credential_ciphertext = ?,
             updated_at = ?
         WHERE id = ? AND status = 'ACTIVE'`,
      )
      .bind(
        input.credentialId,
        input.credentialHash,
        input.credentialCiphertext,
        input.nowIso,
        input.stationId,
      )
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async revokeStation(stationId: string, nowIso: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE stations
         SET status = 'REVOKED', revoked_at = ?, updated_at = ?
         WHERE id = ? AND status = 'ACTIVE'`,
      )
      .bind(nowIso, nowIso, stationId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async touchStationSeen(stationId: string, nowIso: string): Promise<void> {
    await this.db
      .prepare(`UPDATE stations SET last_seen_at = ?, updated_at = ? WHERE id = ?`)
      .bind(nowIso, nowIso, stationId)
      .run();
  }

  /**
   * Atomically record a station-scoped request nonce.
   * Returns false on duplicate/replayed nonce.
   */
  async recordNonceIfUnused(
    stationId: string,
    nonce: string,
    expiresAt: string,
    nowIso: string,
  ): Promise<boolean> {
    try {
      await this.db
        .prepare(
          `INSERT INTO agent_request_nonces (station_id, nonce, expires_at, created_at)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(stationId, nonce, expiresAt, nowIso)
        .run();
      return true;
    } catch {
      return false;
    }
  }

  async createPrintJobFromPaidOrder(input: {
    jobId: string;
    orderId: string;
    shopId: string;
    stationId: string;
    documentId: string;
    documentSha256: string;
    printSettingsJson: string;
    nowIso: string;
  }): Promise<PrintJobRow> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO print_jobs (
            id, order_id, shop_id, station_id, document_id, document_sha256,
            print_settings_json, status, priority, attempt_count,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', 100, 0, ?, ?)`,
        )
        .bind(
          input.jobId,
          input.orderId,
          input.shopId,
          input.stationId,
          input.documentId,
          input.documentSha256,
          input.printSettingsJson,
          input.nowIso,
          input.nowIso,
        ),
      this.db
        .prepare(
          `INSERT INTO print_job_events (
            id, job_id, previous_state, new_state, actor_type, actor_id, metadata_json, created_at
          ) VALUES (?, ?, NULL, 'QUEUED', 'SYSTEM', 'dispatch', ?, ?)`,
        )
        .bind(
          generateId('pje'),
          input.jobId,
          JSON.stringify({ orderId: input.orderId, stationId: input.stationId }),
          input.nowIso,
        ),
    ]);

    const job = await this.getJobById(input.jobId);
    if (!job) throw new Error('Failed to load created print job.');
    return job;
  }

  async getJobById(jobId: string): Promise<PrintJobRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM print_jobs WHERE id = ? LIMIT 1`)
      .bind(jobId)
      .first<PrintJobRow>();
    return row ?? null;
  }

  async getJobByOrderId(orderId: string): Promise<PrintJobRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM print_jobs WHERE order_id = ? LIMIT 1`)
      .bind(orderId)
      .first<PrintJobRow>();
    return row ?? null;
  }

  async getJobEvents(jobId: string): Promise<PrintJobEventRow[]> {
    const res = await this.db
      .prepare(
        `SELECT * FROM print_job_events WHERE job_id = ? ORDER BY created_at ASC, rowid ASC`,
      )
      .bind(jobId)
      .all<PrintJobEventRow>();
    return res.results ?? [];
  }

  async orderHasVerifiedPayment(orderId: string): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT id FROM payment_events
         WHERE order_id = ?
           AND event_type = 'payment.succeeded'
           AND signature_valid = 1
           AND outcome = 'PROCESSED'
         LIMIT 1`,
      )
      .bind(orderId)
      .first<{ id: string }>();
    return row !== null;
  }

  /**
   * Atomically lease the next highest-priority QUEUED job for a station.
   */
  async leaseNextQueuedJob(input: {
    stationId: string;
    shopId: string;
    leaseTokenHash: string;
    leaseExpiresAt: string;
    nowIso: string;
  }): Promise<PrintJobRow | null> {
    const candidate = await this.db
      .prepare(
        `SELECT id FROM print_jobs
         WHERE station_id = ? AND shop_id = ? AND status = 'QUEUED'
         ORDER BY priority ASC, created_at ASC
         LIMIT 1`,
      )
      .bind(input.stationId, input.shopId)
      .first<{ id: string }>();

    if (!candidate) return null;

    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE print_jobs
           SET status = 'LEASED',
               lease_token_hash = ?,
               lease_expires_at = ?,
               attempt_count = attempt_count + 1,
               updated_at = ?
           WHERE id = ? AND station_id = ? AND shop_id = ? AND status = 'QUEUED'`,
        )
        .bind(
          input.leaseTokenHash,
          input.leaseExpiresAt,
          input.nowIso,
          candidate.id,
          input.stationId,
          input.shopId,
        ),
      this.db
        .prepare(
          `INSERT INTO print_job_events (
            id, job_id, previous_state, new_state, actor_type, actor_id, metadata_json, created_at
          )
          SELECT ?, ?, 'QUEUED', 'LEASED', 'AGENT', ?, ?, ?
          WHERE changes() = 1`,
        )
        .bind(
          generateId('pje'),
          candidate.id,
          input.stationId,
          JSON.stringify({ leaseExpiresAt: input.leaseExpiresAt }),
          input.nowIso,
        ),
    ]);

    if ((results[0]?.meta?.changes ?? 0) !== 1) {
      return null;
    }

    return this.getJobById(candidate.id);
  }

  async extendLease(
    jobId: string,
    stationId: string,
    leaseExpiresAt: string,
    nowIso: string,
  ): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE print_jobs
         SET lease_expires_at = ?, updated_at = ?
         WHERE id = ?
           AND station_id = ?
           AND status IN ('LEASED', 'ACKNOWLEDGED', 'DOWNLOADING', 'VALIDATING', 'SUBMITTING', 'SUBMITTED', 'SPOOLING')
           AND lease_expires_at > ?`,
      )
      .bind(leaseExpiresAt, nowIso, jobId, stationId, nowIso)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async transitionJobState(input: {
    jobId: string;
    stationId: string;
    fromState: PrintJobStatus;
    toState: PrintJobStatus;
    actorType: 'SYSTEM' | 'AGENT' | 'OPERATOR';
    actorId: string;
    nowIso: string;
    spoolerJobId?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    metadata?: Record<string, unknown>;
    clearLease?: boolean;
  }): Promise<boolean> {
    if (!VALID_PRINT_JOB_TRANSITIONS[input.fromState].has(input.toState)) {
      return false;
    }

    const completedAt = input.toState === 'COMPLETED' ? input.nowIso : null;
    const clearLeaseSql = input.clearLease
      ? ', lease_token_hash = NULL, lease_expires_at = NULL'
      : '';

    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE print_jobs
           SET status = ?,
               spooler_job_id = COALESCE(?, spooler_job_id),
               last_error_code = COALESCE(?, last_error_code),
               last_error_message = COALESCE(?, last_error_message),
               completed_at = COALESCE(?, completed_at),
               updated_at = ?
               ${clearLeaseSql}
           WHERE id = ? AND station_id = ? AND status = ?`,
        )
        .bind(
          input.toState,
          input.spoolerJobId ?? null,
          input.errorCode ?? null,
          input.errorMessage ?? null,
          completedAt,
          input.nowIso,
          input.jobId,
          input.stationId,
          input.fromState,
        ),
      this.db
        .prepare(
          `INSERT INTO print_job_events (
            id, job_id, previous_state, new_state, actor_type, actor_id, metadata_json, created_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?
          WHERE changes() = 1`,
        )
        .bind(
          generateId('pje'),
          input.jobId,
          input.fromState,
          input.toState,
          input.actorType,
          input.actorId,
          JSON.stringify(input.metadata ?? {}),
          input.nowIso,
        ),
    ]);

    return (results[0]?.meta?.changes ?? 0) === 1;
  }

  /**
   * Handle expired leases safely:
   * - Pre-submission states (LEASED/ACKNOWLEDGED/DOWNLOADING/VALIDATING) -> RECONCILIATION_REQUIRED
   *   (explicit recovery required — never assume safe silently if unclear).
   * - Submission/post-submission states (SUBMITTING/SUBMITTED/SPOOLING) -> UNKNOWN
   *   (NEVER auto-requeued!).
   */
  async expireStaleLeases(nowIso: string): Promise<string[]> {
    const expired = await this.db
      .prepare(
        `SELECT id, station_id, status FROM print_jobs
         WHERE status IN ('LEASED', 'ACKNOWLEDGED', 'DOWNLOADING', 'VALIDATING', 'SUBMITTING', 'SUBMITTED', 'SPOOLING')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= ?`,
      )
      .bind(nowIso)
      .all<{ id: string; station_id: string; status: PrintJobStatus }>();

    const transitioned: string[] = [];
    for (const row of expired.results ?? []) {
      const target: PrintJobStatus =
        row.status === 'SUBMITTING' || row.status === 'SUBMITTED' || row.status === 'SPOOLING'
          ? 'UNKNOWN'
          : 'RECONCILIATION_REQUIRED';
      const ok = await this.transitionJobState({
        jobId: row.id,
        stationId: row.station_id,
        fromState: row.status,
        toState: target,
        actorType: 'SYSTEM',
        actorId: 'lease_expiry',
        nowIso,
        errorCode: 'LEASE_EXPIRED',
        errorMessage: `Lease expired while in state '${row.status}'. Explicit reconciliation required before any retry.`,
        clearLease: true,
      });
      if (ok) transitioned.push(row.id);
    }
    return transitioned;
  }

  async createDownloadToken(input: {
    id: string;
    jobId: string;
    stationId: string;
    tokenHash: string;
    expiresAt: string;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO agent_download_tokens (
          id, job_id, station_id, token_hash, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.jobId,
        input.stationId,
        input.tokenHash,
        input.expiresAt,
        input.nowIso,
      )
      .run();
  }

  async consumeDownloadToken(
    jobId: string,
    stationId: string,
    tokenHash: string,
    nowIso: string,
  ): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE agent_download_tokens
         SET used_at = ?
         WHERE job_id = ?
           AND station_id = ?
           AND token_hash = ?
           AND used_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > ?`,
      )
      .bind(nowIso, jobId, stationId, tokenHash, nowIso)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }
}
