/**
 * Parameterized D1 repository for M7.2.1 authenticated locker commands.
 *
 * Security invariants:
 * - D1 is the single authoritative locker state.
 * - Expired UNLOCK command leases transition to UNKNOWN (NEVER auto-replayed!).
 * - Idempotency key uniqueness prevents duplicate unlock commands.
 */

export type LockerCommandType = 'UNLOCK' | 'OPEN_DOOR' | 'CLOSE_DOOR' | 'DIAGNOSTIC';

export type LockerCommandStatus =
  | 'QUEUED'
  | 'LEASED'
  | 'ACKNOWLEDGED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'FAILED'
  | 'EXPIRED'
  | 'UNKNOWN'
  | 'RECONCILIATION_REQUIRED';

export interface LockerCommandRow {
  id: string;
  shop_id: string;
  locker_bank_id: string;
  compartment_id: string;
  order_id: string | null;
  collection_session_id: string | null;
  command_type: LockerCommandType;
  idempotency_key: string;
  status: LockerCommandStatus;
  claimed_by_station_id: string | null;
  lease_token_hash: string | null;
  lease_expires_at: string | null;
  attempt_count: number;
  result_code: string | null;
  result_message: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export class LockerCommandRepository {
  constructor(private readonly db: D1Database) {}

  async enqueueCommand(input: {
    id: string;
    shopId: string;
    lockerBankId: string;
    compartmentId: string;
    orderId?: string | null;
    collectionSessionId?: string | null;
    commandType: LockerCommandType;
    idempotencyKey: string;
    expiresAt: string;
    nowIso: string;
  }): Promise<LockerCommandRow> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO locker_commands (
          id, shop_id, locker_bank_id, compartment_id, order_id, collection_session_id,
          command_type, idempotency_key, status, attempt_count, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', 0, ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.shopId,
        input.lockerBankId,
        input.compartmentId,
        input.orderId ?? null,
        input.collectionSessionId ?? null,
        input.commandType,
        input.idempotencyKey,
        input.expiresAt,
        input.nowIso,
        input.nowIso,
      )
      .run();

    const row = await this.db
      .prepare(`SELECT * FROM locker_commands WHERE idempotency_key = ? LIMIT 1`)
      .bind(input.idempotencyKey)
      .first<LockerCommandRow>();
    if (!row) throw new Error('Failed to load enqueued locker command.');
    return row;
  }

  async getById(commandId: string): Promise<LockerCommandRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM locker_commands WHERE id = ? LIMIT 1`)
      .bind(commandId)
      .first<LockerCommandRow>();
    return row ?? null;
  }

  /**
   * Quarantine expired in-flight leases as UNKNOWN (never auto-replay ambiguous UNLOCK!).
   * Also expire queued commands past their `expires_at`.
   */
  async expireStaleCommands(nowIso: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE locker_commands
         SET status = 'UNKNOWN',
             lease_token_hash = NULL,
             lease_expires_at = NULL,
             result_code = COALESCE(result_code, 'LEASE_EXPIRED_UNCERTAIN'),
             result_message = COALESCE(result_message, 'Lease expired before confirmation; never auto-replayed.'),
             updated_at = ?
         WHERE status IN ('LEASED', 'ACKNOWLEDGED', 'EXECUTING')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= ?`,
      )
      .bind(nowIso, nowIso)
      .run();

    await this.db
      .prepare(
        `UPDATE locker_commands
         SET status = 'EXPIRED', updated_at = ?
         WHERE status = 'QUEUED' AND expires_at <= ?`,
      )
      .bind(nowIso, nowIso)
      .run();
  }

  async leaseNextCommand(input: {
    shopId: string;
    stationId: string;
    leaseTokenHash: string;
    leaseExpiresAt: string;
    nowIso: string;
  }): Promise<LockerCommandRow | null> {
    const candidate = await this.db
      .prepare(
        `SELECT id FROM locker_commands
         WHERE shop_id = ? AND status = 'QUEUED' AND expires_at > ?
         ORDER BY created_at ASC
         LIMIT 1`,
      )
      .bind(input.shopId, input.nowIso)
      .first<{ id: string }>();

    if (!candidate) return null;

    const res = await this.db
      .prepare(
        `UPDATE locker_commands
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
    return this.getById(candidate.id);
  }

  async acknowledgeCommand(
    commandId: string,
    stationId: string,
    nowIso: string,
  ): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE locker_commands
         SET status = 'ACKNOWLEDGED', updated_at = ?
         WHERE id = ? AND claimed_by_station_id = ? AND status = 'LEASED'`,
      )
      .bind(nowIso, commandId, stationId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async completeCommand(input: {
    commandId: string;
    stationId: string;
    resultCode?: string | null;
    resultMessage?: string | null;
    nowIso: string;
  }): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE locker_commands
         SET status = 'COMPLETED',
             lease_token_hash = NULL,
             lease_expires_at = NULL,
             result_code = ?,
             result_message = ?,
             completed_at = ?,
             updated_at = ?
         WHERE id = ? AND claimed_by_station_id = ?
           AND status IN ('LEASED', 'ACKNOWLEDGED', 'EXECUTING')`,
      )
      .bind(
        input.resultCode ?? 'SIMULATED_OK',
        input.resultMessage ?? 'Simulated locker command completed.',
        input.nowIso,
        input.nowIso,
        input.commandId,
        input.stationId,
      )
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  async failCommand(input: {
    commandId: string;
    stationId: string;
    targetStatus: 'FAILED' | 'UNKNOWN' | 'RECONCILIATION_REQUIRED';
    resultCode: string;
    resultMessage: string;
    nowIso: string;
  }): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE locker_commands
         SET status = ?,
             lease_token_hash = NULL,
             lease_expires_at = NULL,
             result_code = ?,
             result_message = ?,
             updated_at = ?
         WHERE id = ? AND claimed_by_station_id = ?
           AND status IN ('LEASED', 'ACKNOWLEDGED', 'EXECUTING')`,
      )
      .bind(
        input.targetStatus,
        input.resultCode,
        input.resultMessage,
        input.nowIso,
        input.commandId,
        input.stationId,
      )
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }
}
