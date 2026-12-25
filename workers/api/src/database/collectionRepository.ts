/**
 * Parameterized D1 repository for M7.2 Smart Collection & QR Locker Simulation.
 *
 * Security invariants:
 * - Single-use collection tokens stored strictly as SHA-256 hashes.
 * - Atomic conditional SQL prevents double compartment allocation and token replay.
 * - Door close NEVER auto-marks collection confirmed; explicit confirmation required.
 */

import { generateId } from '../security/crypto';

export type CompartmentStatus =
  | 'AVAILABLE'
  | 'RESERVED'
  | 'OCCUPIED'
  | 'UNLOCKED'
  | 'FAULT'
  | 'OUT_OF_SERVICE';

export type DoorState = 'DOOR_CLOSED' | 'DOOR_OPEN' | 'SENSOR_FAULT';

export type CollectionStatus =
  | 'READY'
  | 'UNLOCKED'
  | 'DOOR_OPEN'
  | 'DOOR_CLOSED'
  | 'COLLECTED'
  | 'REVOKED'
  | 'EXPIRED'
  | 'UNLOCK_UNCERTAIN';

export interface LockerCompartmentRow {
  id: string;
  shop_id: string;
  locker_bank_id: string;
  display_label: string;
  status: CompartmentStatus;
  door_state: DoorState;
  assigned_order_id: string | null;
  assigned_at: string | null;
  last_activity_at: string;
}

export interface CollectionSessionRow {
  id: string;
  order_id: string;
  shop_id: string;
  print_job_id: string;
  compartment_id: string;
  completion_mode: 'SIMULATED';
  token_hash: string;
  status: CollectionStatus;
  token_consumed_at: string | null;
  unlocked_at: string | null;
  door_opened_at: string | null;
  door_closed_at: string | null;
  collected_at: string | null;
  revoked_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export interface LockerEventRow {
  id: string;
  compartment_id: string;
  shop_id: string;
  order_id: string | null;
  collection_session_id: string | null;
  event_type: string;
  actor_type: 'STUDENT' | 'OPERATOR' | 'SIMULATOR' | 'SYSTEM';
  actor_id: string | null;
  metadata_json: string | null;
  created_at: string;
}

export class CollectionRepository {
  constructor(private readonly db: D1Database) {}

  async listCompartments(shopId?: string): Promise<LockerCompartmentRow[]> {
    if (shopId) {
      const res = await this.db
        .prepare(`SELECT * FROM locker_compartments WHERE shop_id = ? ORDER BY id ASC`)
        .bind(shopId)
        .all<LockerCompartmentRow>();
      return res.results ?? [];
    }
    const res = await this.db
      .prepare(`SELECT * FROM locker_compartments ORDER BY shop_id ASC, id ASC`)
      .all<LockerCompartmentRow>();
    return res.results ?? [];
  }

  async getCompartment(compartmentId: string): Promise<LockerCompartmentRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM locker_compartments WHERE id = ? LIMIT 1`)
      .bind(compartmentId)
      .first<LockerCompartmentRow>();
    return row ?? null;
  }

  async allocateCompartmentAtomic(
    shopId: string,
    orderId: string,
    nowIso: string,
  ): Promise<LockerCompartmentRow | null> {
    const candidates = await this.db
      .prepare(
        `SELECT id FROM locker_compartments
         WHERE shop_id = ? AND status = 'AVAILABLE' AND assigned_order_id IS NULL
         ORDER BY id ASC
         LIMIT 6`,
      )
      .bind(shopId)
      .all<{ id: string }>();

    for (const candidate of candidates.results ?? []) {
      const res = await this.db
        .prepare(
          `UPDATE locker_compartments
           SET status = 'OCCUPIED',
               assigned_order_id = ?,
               assigned_at = ?,
               last_activity_at = ?
           WHERE id = ? AND shop_id = ? AND status = 'AVAILABLE' AND assigned_order_id IS NULL`,
        )
        .bind(orderId, nowIso, nowIso, candidate.id, shopId)
        .run();
      if ((res.meta?.changes ?? 0) === 1) {
        return this.getCompartment(candidate.id);
      }
    }
    return null;
  }

  async releaseCompartment(compartmentId: string, nowIso: string): Promise<void> {
    await this.db
      .prepare(
        `UPDATE locker_compartments
         SET status = 'AVAILABLE',
             door_state = 'DOOR_CLOSED',
             assigned_order_id = NULL,
             assigned_at = NULL,
             last_activity_at = ?
         WHERE id = ? AND status NOT IN ('FAULT', 'OUT_OF_SERVICE')`,
      )
      .bind(nowIso, compartmentId)
      .run();
  }

  async createCollectionSession(input: {
    id: string;
    orderId: string;
    shopId: string;
    printJobId: string;
    compartmentId: string;
    tokenHash: string;
    expiresAt: string;
    nowIso: string;
  }): Promise<CollectionSessionRow> {
    await this.db
      .prepare(
        `INSERT INTO collection_sessions (
          id, order_id, shop_id, print_job_id, compartment_id,
          completion_mode, token_hash, status, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'SIMULATED', ?, 'READY', ?, ?, ?)`,
      )
      .bind(
        input.id,
        input.orderId,
        input.shopId,
        input.printJobId,
        input.compartmentId,
        input.tokenHash,
        input.expiresAt,
        input.nowIso,
        input.nowIso,
      )
      .run();
    const row = await this.getByOrderId(input.orderId);
    if (!row) throw new Error('Failed to load created collection session.');
    return row;
  }

  async getByOrderId(orderId: string): Promise<CollectionSessionRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM collection_sessions WHERE order_id = ? LIMIT 1`)
      .bind(orderId)
      .first<CollectionSessionRow>();
    return row ?? null;
  }

  async getByTokenHash(tokenHash: string): Promise<CollectionSessionRow | null> {
    const row = await this.db
      .prepare(`SELECT * FROM collection_sessions WHERE token_hash = ? LIMIT 1`)
      .bind(tokenHash)
      .first<CollectionSessionRow>();
    return row ?? null;
  }

  async consumeTokenAndUnlockAtomic(
    sessionId: string,
    compartmentId: string,
    nowIso: string,
  ): Promise<boolean> {
    const consumeRes = await this.db
      .prepare(
        `UPDATE collection_sessions
         SET status = 'UNLOCKED',
             token_consumed_at = ?,
             unlocked_at = ?,
             updated_at = ?
         WHERE id = ?
           AND status = 'READY'
           AND token_consumed_at IS NULL
           AND revoked_at IS NULL
           AND expires_at > ?`,
      )
      .bind(nowIso, nowIso, nowIso, sessionId, nowIso)
      .run();

    if ((consumeRes.meta?.changes ?? 0) !== 1) return false;

    const unlockRes = await this.db
      .prepare(
        `UPDATE locker_compartments
         SET status = 'UNLOCKED', last_activity_at = ?
         WHERE id = ? AND status IN ('OCCUPIED', 'RESERVED')`,
      )
      .bind(nowIso, compartmentId)
      .run();

    if ((unlockRes.meta?.changes ?? 0) !== 1) {
      // Token consumed but unlock failed => NEVER auto-retry; mark UNLOCK_UNCERTAIN.
      await this.db
        .prepare(
          `UPDATE collection_sessions
           SET status = 'UNLOCK_UNCERTAIN', updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, sessionId)
        .run();
      return false;
    }

    return true;
  }

  async recordDoorEvent(input: {
    compartmentId: string;
    eventType: 'OPEN' | 'CLOSE' | 'TIMEOUT' | 'SENSOR_FAULT';
    nowIso: string;
    actorType?: 'OPERATOR' | 'SIMULATOR' | 'SYSTEM';
    actorId?: string | null;
  }): Promise<LockerCompartmentRow | null> {
    const comp = await this.getCompartment(input.compartmentId);
    if (!comp) return null;

    const nextDoorState: DoorState =
      input.eventType === 'OPEN'
        ? 'DOOR_OPEN'
        : input.eventType === 'CLOSE'
          ? 'DOOR_CLOSED'
          : input.eventType === 'SENSOR_FAULT'
            ? 'SENSOR_FAULT'
            : comp.door_state;

    await this.db
      .prepare(
        `UPDATE locker_compartments
         SET door_state = ?,
             status = CASE WHEN ? = 'SENSOR_FAULT' THEN 'FAULT' ELSE status END,
             last_activity_at = ?
         WHERE id = ?`,
      )
      .bind(nextDoorState, input.eventType, input.nowIso, comp.id)
      .run();

    let sessionId: string | null = null;
    if (comp.assigned_order_id) {
      const sess = await this.getByOrderId(comp.assigned_order_id);
      if (sess) {
        sessionId = sess.id;
        // IMPORTANT: door CLOSE never auto-marks COLLECTED!
        if (input.eventType === 'OPEN') {
          await this.db
            .prepare(
              `UPDATE collection_sessions
               SET status = 'DOOR_OPEN', door_opened_at = COALESCE(door_opened_at, ?), updated_at = ?
               WHERE id = ? AND status IN ('UNLOCKED', 'DOOR_CLOSED')`,
            )
            .bind(input.nowIso, input.nowIso, sess.id)
            .run();
        } else if (input.eventType === 'CLOSE') {
          await this.db
            .prepare(
              `UPDATE collection_sessions
               SET status = 'DOOR_CLOSED', door_closed_at = COALESCE(door_closed_at, ?), updated_at = ?
               WHERE id = ? AND status IN ('UNLOCKED', 'DOOR_OPEN')`,
            )
            .bind(input.nowIso, input.nowIso, sess.id)
            .run();
        }
      }
    }

    await this.appendEvent({
      compartmentId: comp.id,
      shopId: comp.shop_id,
      orderId: comp.assigned_order_id,
      collectionSessionId: sessionId,
      eventType: `DOOR_${input.eventType}`,
      actorType: input.actorType ?? 'SIMULATOR',
      actorId: input.actorId ?? null,
      nowIso: input.nowIso,
    });

    return this.getCompartment(comp.id);
  }

  async confirmCollection(
    orderId: string,
    nowIso: string,
  ): Promise<{ session: CollectionSessionRow; alreadyCollected: boolean } | null> {
    const sess = await this.getByOrderId(orderId);
    if (!sess) return null;
    if (sess.status === 'COLLECTED') {
      return { session: sess, alreadyCollected: true };
    }
    if (!['UNLOCKED', 'DOOR_OPEN', 'DOOR_CLOSED'].includes(sess.status)) {
      return null;
    }

    await this.db
      .prepare(
        `UPDATE collection_sessions
         SET status = 'COLLECTED', collected_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(nowIso, nowIso, sess.id)
      .run();

    await this.releaseCompartment(sess.compartment_id, nowIso);
    await this.appendEvent({
      compartmentId: sess.compartment_id,
      shopId: sess.shop_id,
      orderId: sess.order_id,
      collectionSessionId: sess.id,
      eventType: 'COLLECTION_CONFIRMED',
      actorType: 'STUDENT',
      nowIso,
    });

    const updated = await this.getByOrderId(orderId);
    return updated ? { session: updated, alreadyCollected: false } : null;
  }

  async revokeToken(orderId: string, nowIso: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE collection_sessions
         SET status = 'REVOKED', revoked_at = ?, updated_at = ?
         WHERE order_id = ? AND status = 'READY' AND revoked_at IS NULL`,
      )
      .bind(nowIso, nowIso, orderId)
      .run();
    return (res.meta?.changes ?? 0) === 1;
  }

  /**
   * Atomically rotate an unconsumed READY collection token (invalidates prior token).
   * Keeps the exact same compartment assignment. Refuses consumed/uncertain/collected sessions.
   */
  async reissueTokenAtomic(input: {
    orderId: string;
    shopId: string;
    newTokenHash: string;
    newExpiresAt: string;
    nowIso: string;
  }): Promise<CollectionSessionRow | null> {
    const existing = await this.getByOrderId(input.orderId);
    if (!existing || existing.shop_id !== input.shopId) return null;
    if (existing.status !== 'READY' || existing.token_consumed_at !== null || existing.revoked_at !== null) {
      return null;
    }
    const comp = await this.getCompartment(existing.compartment_id);
    if (!comp || comp.status === 'FAULT' || comp.status === 'OUT_OF_SERVICE') {
      return null;
    }

    const res = await this.db
      .prepare(
        `UPDATE collection_sessions
         SET token_hash = ?,
             expires_at = ?,
             updated_at = ?
         WHERE id = ?
           AND shop_id = ?
           AND status = 'READY'
           AND token_consumed_at IS NULL
           AND revoked_at IS NULL
           AND token_hash = ?`,
      )
      .bind(
        input.newTokenHash,
        input.newExpiresAt,
        input.nowIso,
        existing.id,
        input.shopId,
        existing.token_hash,
      )
      .run();

    if ((res.meta?.changes ?? 0) !== 1) return null;
    return this.getByOrderId(input.orderId);
  }

  async setCompartmentFault(
    compartmentId: string,
    isFault: boolean,
    nowIso: string,
  ): Promise<LockerCompartmentRow | null> {
    const comp = await this.getCompartment(compartmentId);
    if (!comp) return null;
    const nextStatus: CompartmentStatus = isFault
      ? 'FAULT'
      : comp.assigned_order_id
        ? 'OCCUPIED'
        : 'AVAILABLE';
    const nextDoor: DoorState = isFault ? comp.door_state : 'DOOR_CLOSED';
    await this.db
      .prepare(
        `UPDATE locker_compartments
         SET status = ?, door_state = ?, last_activity_at = ?
         WHERE id = ?`,
      )
      .bind(nextStatus, nextDoor, nowIso, compartmentId)
      .run();
    await this.appendEvent({
      compartmentId,
      shopId: comp.shop_id,
      orderId: comp.assigned_order_id,
      eventType: isFault ? 'FAULT_SET' : 'FAULT_CLEARED',
      actorType: 'OPERATOR',
      nowIso,
    });
    return this.getCompartment(compartmentId);
  }

  async appendEvent(input: {
    compartmentId: string;
    shopId: string;
    orderId?: string | null;
    collectionSessionId?: string | null;
    eventType: string;
    actorType: 'STUDENT' | 'OPERATOR' | 'SIMULATOR' | 'SYSTEM';
    actorId?: string | null;
    metadata?: Record<string, unknown>;
    nowIso: string;
  }): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO locker_events (
          id, compartment_id, shop_id, order_id, collection_session_id,
          event_type, actor_type, actor_id, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        generateId('levt'),
        input.compartmentId,
        input.shopId,
        input.orderId ?? null,
        input.collectionSessionId ?? null,
        input.eventType,
        input.actorType,
        input.actorId ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        input.nowIso,
      )
      .run();
  }

  async listEvents(limit = 50, compartmentId?: string): Promise<LockerEventRow[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    if (compartmentId) {
      const res = await this.db
        .prepare(
          `SELECT * FROM locker_events WHERE compartment_id = ?
           ORDER BY created_at DESC LIMIT ?`,
        )
        .bind(compartmentId, safeLimit)
        .all<LockerEventRow>();
      return res.results ?? [];
    }
    const res = await this.db
      .prepare(`SELECT * FROM locker_events ORDER BY created_at DESC LIMIT ?`)
      .bind(safeLimit)
      .all<LockerEventRow>();
    return res.results ?? [];
  }
}
