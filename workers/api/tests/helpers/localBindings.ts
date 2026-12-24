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

const MIGRATION_PATH = resolve(
  process.cwd(),
  'migrations',
  '0001_m2_core_schema.sql',
);

export function createTestD1(): { db: D1Database; rawDb: SqliteDb } {
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const migrationSql = readFileSync(MIGRATION_PATH, 'utf8');
  rawDb.exec(migrationSql);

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
