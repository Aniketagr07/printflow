import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => {
    exec: (sql: string) => void;
    prepare: (sql: string) => {
      get: (...args: unknown[]) => unknown;
      all: (...args: unknown[]) => unknown[];
      run: (...args: unknown[]) => { changes?: number; lastInsertRowid?: number };
    };
  };
};

type SqliteDb = InstanceType<typeof DatabaseSync>;

const MIGRATION_0001_PATH = resolve(
  process.cwd(),
  'migrations',
  '0001_m2_core_schema.sql',
);
const MIGRATION_0002_PATH = resolve(
  process.cwd(),
  'migrations',
  '0002_m3_processing_pricing_orders_payments.sql',
);
const MIGRATION_0003_PATH = resolve(
  process.cwd(),
  'migrations',
  '0003_m3_official_a4_rate_card.sql',
);
const MIGRATION_0004_PATH = resolve(
  process.cwd(),
  'migrations',
  '0004_m4_agent_bridge.sql',
);
const MIGRATION_0005_PATH = resolve(
  process.cwd(),
  'migrations',
  '0005_m6_security_auto_processing.sql',
);
const MIGRATION_0006_PATH = resolve(
  process.cwd(),
  'migrations',
  '0006_m6_2_kv_quota.sql',
);
const MIGRATION_0007_PATH = resolve(
  process.cwd(),
  'migrations',
  '0007_m7_2_smart_collection.sql',
);
const MIGRATION_0008_PATH = resolve(
  process.cwd(),
  'migrations',
  '0008_m7_2_1_collection_integration.sql',
);

export function createTestD1(): { db: D1Database; rawDb: SqliteDb } {
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec('PRAGMA foreign_keys = ON;');
  rawDb.exec(readFileSync(MIGRATION_0001_PATH, 'utf8'));
  rawDb.exec(readFileSync(MIGRATION_0002_PATH, 'utf8'));
  rawDb.exec(readFileSync(MIGRATION_0003_PATH, 'utf8'));
  rawDb.exec(readFileSync(MIGRATION_0004_PATH, 'utf8'));
  rawDb.exec(readFileSync(MIGRATION_0005_PATH, 'utf8'));
  rawDb.exec(readFileSync(MIGRATION_0006_PATH, 'utf8'));
  rawDb.exec(readFileSync(MIGRATION_0007_PATH, 'utf8'));
  rawDb.exec(readFileSync(MIGRATION_0008_PATH, 'utf8'));

  const makeStatement = (sql: string, boundArgs: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return makeStatement(sql, args);
    },
    async first<T = Record<string, unknown>>() {
      const row = rawDb.prepare(sql).get(...(boundArgs as never[]));
      return (row as T | undefined) ?? null;
    },
    async all<T = Record<string, unknown>>() {
      const rows = rawDb.prepare(sql).all(...(boundArgs as never[]));
      return {
        results: rows as T[],
        success: true,
        meta: { changes: 0, last_row_id: 0 },
      };
    },
    async run() {
      const info = rawDb.prepare(sql).run(...(boundArgs as never[]));
      return {
        results: [],
        success: true,
        meta: {
          changes: Number(info.changes ?? 0),
          last_row_id: Number(info.lastInsertRowid ?? 0),
        },
      };
    },
  });

  const db = {
    prepare(sql: string) {
      return makeStatement(sql);
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      rawDb.exec('BEGIN IMMEDIATE;');
      try {
        const results = [];
        for (const stmt of statements) {
          results.push(await stmt.run());
        }
        rawDb.exec('COMMIT;');
        return results;
      } catch (err) {
        rawDb.exec('ROLLBACK;');
        throw err;
      }
    },
    async exec(sql: string) {
      rawDb.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;

  return { db, rawDb };
}

interface StoredR2Entry {
  bytes: Uint8Array;
  contentType?: string;
  customMetadata?: Record<string, string>;
}

export function createTestR2(): {
  bucket: R2Bucket;
  store: Map<string, StoredR2Entry>;
} {
  const store = new Map<string, StoredR2Entry>();

  const bucket = {
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      options?: {
        httpMetadata?: { contentType?: string };
        customMetadata?: Record<string, string>;
      },
    ) {
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : typeof value === 'string'
            ? new TextEncoder().encode(value)
            : new Uint8Array(value);
      store.set(key, {
        bytes,
        contentType: options?.httpMetadata?.contentType,
        customMetadata: options?.customMetadata,
      });
      return { key, size: bytes.byteLength };
    },
    async head(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        httpMetadata: entry.contentType ? { contentType: entry.contentType } : {},
        customMetadata: entry.customMetadata ?? {},
      };
    },
    async get(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        key,
        size: entry.bytes.byteLength,
        httpMetadata: entry.contentType ? { contentType: entry.contentType } : {},
        customMetadata: entry.customMetadata ?? {},
        async arrayBuffer() {
          return entry.bytes.buffer.slice(
            entry.bytes.byteOffset,
            entry.bytes.byteOffset + entry.bytes.byteLength,
          );
        },
      };
    },
    async delete(key: string | string[]) {
      const keys = Array.isArray(key) ? key : [key];
      for (const k of keys) {
        store.delete(k);
      }
    },
  } as unknown as R2Bucket;

  return { bucket, store };
}

interface StoredKvEntry {
  value: Uint8Array;
  metadata: unknown;
  expiresAtMs?: number;
}

export function createTestKv(): {
  kv: KVNamespace;
  store: Map<string, StoredKvEntry>;
} {
  const store = new Map<string, StoredKvEntry>();

  const kv = {
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      options?: { expirationTtl?: number; metadata?: unknown },
    ) {
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : typeof value === 'string'
            ? new TextEncoder().encode(value)
            : new Uint8Array(value);
      const expiresAtMs = options?.expirationTtl
        ? Date.now() + options.expirationTtl * 1000
        : undefined;
      store.set(key, { value: bytes, metadata: options?.metadata ?? null, expiresAtMs });
    },
    async getWithMetadata(key: string) {
      const entry = store.get(key);
      if (!entry) return { value: null, metadata: null, cacheStatus: null };
      if (entry.expiresAtMs !== undefined && Date.now() >= entry.expiresAtMs) {
        store.delete(key);
        return { value: null, metadata: null, cacheStatus: null };
      }
      return {
        value: entry.value.buffer.slice(
          entry.value.byteOffset,
          entry.value.byteOffset + entry.value.byteLength,
        ),
        metadata: entry.metadata,
        cacheStatus: null,
      };
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as KVNamespace;

  return { kv, store };
}

export function seedShop(
  rawDb: SqliteDb,
  id = 'shop_demo_local',
  code = 'DEMO-SHOP',
  name = 'Demo Shop',
): void {
  const now = new Date().toISOString();
  rawDb
    .prepare(
      `INSERT INTO shops (id, code, name, status, currency, created_at, updated_at)
       VALUES (?, ?, ?, 'ACTIVE', 'INR', ?, ?)`,
    )
    .run(id, code, name, now, now);
}

export function seedDemoPricing(
  rawDb: SqliteDb,
  shopId = 'shop_demo_local',
  id = 'prc_demo_v2_official_a4',
): void {
  const now = new Date().toISOString();
  rawDb
    .prepare(
      `INSERT INTO pricing_versions (
        id, shop_id, version_number, label, currency,
        a4_bw_per_page_paise, a4_color_per_page_paise,
        a3_bw_per_page_paise, a3_color_per_page_paise,
        duplex_policy, duplex_discount_per_sheet_paise,
        service_fee_paise, min_order_paise, is_active, is_demo, created_at
      ) VALUES (?, ?, 2, 'Official A4 Rate Card v2', 'INR', 200, 1000, 0, 0, 'PER_IMPRESSION', 0, 0, 0, 1, 0, ?)`,
    )
    .run(id, shopId, now);

  const insertTier = rawDb.prepare(
    `INSERT INTO pricing_tiers (
      id, pricing_version_id, paper_size, color_mode, duplex,
      min_pages, max_pages, rate_per_page_side_paise, created_at
    ) VALUES (?, ?, 'A4', ?, ?, ?, ?, ?, ?)`,
  );

  const tiers: Array<[string, 'color' | 'bw', number, number, number | null, number]> = [
    ['cs1', 'color', 0, 1, 10, 1000],
    ['cs2', 'color', 0, 11, 100, 900],
    ['cs3', 'color', 0, 101, null, 700],
    ['bws1', 'bw', 0, 1, 10, 200],
    ['bws2', 'bw', 0, 11, 100, 150],
    ['bws3', 'bw', 0, 101, null, 100],
    ['cd1', 'color', 1, 1, 10, 700],
    ['cd2', 'color', 1, 11, 100, 600],
    ['cd3', 'color', 1, 101, null, 350],
    ['bwd1', 'bw', 1, 1, 10, 200],
    ['bwd2', 'bw', 1, 11, 100, 100],
    ['bwd3', 'bw', 1, 101, null, 80],
  ];

  for (const [suffix, color, duplex, minP, maxP, rate] of tiers) {
    insertTier.run(`${id}_${suffix}`, id, color, duplex, minP, maxP, rate, now);
  }
}
