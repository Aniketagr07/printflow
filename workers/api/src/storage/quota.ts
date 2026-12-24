/**
 * Atomic, race-free D1 daily KV quota guard.
 *
 * Enforces conservative daily KV write/delete limits across ALL Worker isolates
 * using conditional SQL updates (never in-memory counters).
 */

export interface QuotaReservationResult {
  allowed: boolean;
  quotaDate: string;
  limit: number;
  currentWrites: number;
}

export function getUtcQuotaDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export class StorageQuotaRepository {
  constructor(private readonly db: D1Database) {}

  async reserveKvWrite(
    limit: number,
    now: Date = new Date(),
  ): Promise<QuotaReservationResult> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const quotaDate = getUtcQuotaDate(now);
    const nowIso = now.toISOString();

    await this.db
      .prepare(
        `INSERT OR IGNORE INTO storage_daily_quotas (quota_date, kv_writes, kv_deletes, updated_at)
         VALUES (?, 0, 0, ?)`,
      )
      .bind(quotaDate, nowIso)
      .run();

    const updated = await this.db
      .prepare(
        `UPDATE storage_daily_quotas
         SET kv_writes = kv_writes + 1, updated_at = ?
         WHERE quota_date = ? AND kv_writes < ?`,
      )
      .bind(nowIso, quotaDate, safeLimit)
      .run();

    const row = await this.db
      .prepare(`SELECT kv_writes FROM storage_daily_quotas WHERE quota_date = ? LIMIT 1`)
      .bind(quotaDate)
      .first<{ kv_writes: number }>();

    return {
      allowed: (updated.meta?.changes ?? 0) === 1,
      quotaDate,
      limit: safeLimit,
      currentWrites: Number(row?.kv_writes ?? safeLimit),
    };
  }

  async getDailyUsage(now: Date = new Date()): Promise<{ kvWrites: number; kvDeletes: number }> {
    const quotaDate = getUtcQuotaDate(now);
    const row = await this.db
      .prepare(
        `SELECT kv_writes, kv_deletes FROM storage_daily_quotas WHERE quota_date = ? LIMIT 1`,
      )
      .bind(quotaDate)
      .first<{ kv_writes: number; kv_deletes: number }>();
    return {
      kvWrites: Number(row?.kv_writes ?? 0),
      kvDeletes: Number(row?.kv_deletes ?? 0),
    };
  }
}
