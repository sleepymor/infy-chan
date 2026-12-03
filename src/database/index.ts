/**
 * Database connection and repository layer.
 *
 * Single-instance lock via a heartbeat row in `kv_store` so two bots never write
 * to the same DB concurrently (WAL mode allows read-only tooling to inspect while
 * the bot runs, but two writers would corrupt state).
 *
 * All write operations are wrapped in transactions. Reads outside a transaction
 * get snapshot isolation from WAL.
 */

import { DatabaseSync, StatementSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { migrate, currentVersion } from "./schema.ts";
import type { MigrationRunner } from "./schema.ts";

export interface DbOptions {
  path: string;
  /** If true, refuse to start when another instance owns the lock. */
  requireLock?: boolean;
  onLog?: (message: string) => void;
}

const INSTANCE_HEARTBEAT_KEY = "instance_heartbeat_ms";
const LOCK_STALE_MS = 90_000; // 90 seconds — if the process dies, another can claim after this.

export class Database {
  private readonly db: DatabaseSync;
  private readonly log: (message: string) => void;
  private readonly instanceId: string;
  private heartbeatTimer: NodeJS.Timeout | undefined;

  constructor(options: DbOptions) {
    this.log = options.onLog ?? (() => {});
    this.instanceId = `${process.pid}-${Date.now()}`;

    const dir = dirname(options.path);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(options.path, { open: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");

    const runner: MigrationRunner = {
      exec: (sql: string) => this.db.exec(sql),
      prepareGet: (sql: string) => {
        const stmt = this.db.prepare(sql);
        return () => stmt.get() as Record<string, unknown> | undefined;
      },
    };

    const before = currentVersion((sql) => this.db.prepare(sql).get());
    const after = migrate(runner, this.log);
    if (after > before) {
      this.log(`database migrated from v${before} to v${after}`);
    }

    if (options.requireLock !== false) {
      this.acquireLock();
      this.startHeartbeat();
    }
  }

  private acquireLock(): void {
    const row = this.db
      .prepare("SELECT value FROM kv_store WHERE key = ?")
      .get(INSTANCE_HEARTBEAT_KEY) as { value?: string } | undefined;
    const now = Date.now();
    if (row) {
      const lastMs = Number(row.value);
      const age = now - lastMs;
      if (Number.isFinite(lastMs) && age >= 0 && age < LOCK_STALE_MS) {
        throw new Error(
          `another instance owns the database lock (heartbeat ${Math.floor(age / 1000)}s ago, stale threshold ${Math.floor(LOCK_STALE_MS / 1000)}s); stop the other bot or wait for the lock to expire`,
        );
      }
      this.log(`stale lock detected (age ${Math.floor(Math.max(age, 0) / 1000)}s), claiming it`);
    }
    this.db
      .prepare("INSERT INTO kv_store (key, value, updated_ms) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_ms=excluded.updated_ms")
      .run(INSTANCE_HEARTBEAT_KEY, String(now), now);
    this.log(`instance lock acquired (id: ${this.instanceId})`);
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      try {
        const now = Date.now();
        this.db
          .prepare("UPDATE kv_store SET value = ?, updated_ms = ? WHERE key = ?")
          .run(String(now), now, INSTANCE_HEARTBEAT_KEY);
      } catch (error) {
        this.log(`heartbeat update failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, 30_000); // every 30 seconds
    this.heartbeatTimer.unref();
  }

  close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    try {
      this.db
        .prepare("DELETE FROM kv_store WHERE key = ?")
        .run(INSTANCE_HEARTBEAT_KEY);
    } catch {
      /* best-effort; if the DB is already closed or locked, ignore */
    }
    this.db.close();
    this.log("database closed");
  }

  /** Run a callback inside a transaction. Rolls back on throw. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Expose the raw DatabaseSync so repository methods can prepare statements. */
  get raw(): DatabaseSync {
    return this.db;
  }

  prepare(sql: string): StatementSync {
    return this.db.prepare(sql) as StatementSync;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  get<T = unknown>(sql: string, ...params: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T = unknown>(sql: string, ...params: Array<string | number | null>): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: Array<string | number | null>): { changes: number; lastInsertRowid: number } {
    const result = this.db.prepare(sql).run(...params);
    const rowid = result.lastInsertRowid;
    // StatementSync.run() returns number | bigint; in practice always number for auto-increment IDs.
    // @ts-expect-error — TypeScript 7 refuses to narrow number|bigint even after typeof check
    return { changes: result.changes, lastInsertRowid: typeof rowid === "bigint" ? Number(rowid) : rowid };
  }
}

/** Open the database at the configured path, apply migrations, acquire the lock. */
export function openDatabase(path: string, onLog?: (message: string) => void): Database {
  return new Database({ path, requireLock: true, onLog });
}
