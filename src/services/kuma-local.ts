/**
 * Uptime Kuma status source — local read-only database.
 *
 * WHY THIS EXISTS. Feature A originally required Kuma's published status-page
 * API, and this instance has none: `status_page`, `group`, and `monitor_group`
 * are all empty (re-verified live 2026-10-27 against a copy of the DB). The
 * badge endpoints are gated on the same membership rows, so they answer
 * `aria-label="N/A"` for every monitor — a dead end, not a fallback.
 *
 * Master then pointed at the Tethys dashboard, which solves the identical
 * problem in production. Its own comment (vite.config.js:18-23) states the
 * reasoning: "Kuma sends X-Frame-Options: SAMEORIGIN and publishes no status
 * page, so an iframe is impossible and its own API needs auth. Reading its
 * database read-only is the only route that needs no credentials." This module
 * follows that proven pattern.
 *
 * SAFETY CONTRACT — this is the part that matters:
 *  - Opened `readOnly: true`. No write statement exists anywhere in this file.
 *  - One short-lived connection per poll, closed in a `finally`. We never hold
 *    a lock across an await.
 *  - `busy_timeout` so a Kuma checkpoint makes us wait briefly, not fail.
 *  - Kuma's process is never signalled, restarted, or reconfigured.
 *  - Schema drift is a hard, loud error naming the missing column — we do not
 *    guess. A Kuma upgrade that renames `heartbeat.time` must break Feature A
 *    visibly rather than silently reporting every service as DOWN.
 *
 * VERIFIED LIVE 2026-10-27 (27 monitors, 26 active):
 *  - `heartbeat.time` is TEXT in `YYYY-MM-DD HH:MM:SS.mmm`, and it is **UTC**
 *    with no zone marker. Freshest beat read 16:25:07.452 while the probing
 *    script's UTC clock said 16:25:20.663 — thirteen seconds apart, not eight
 *    hours. This is the single most dangerous detail here: `Date.parse` treats a
 *    bare date-time as LOCAL time, so on this GMT+8 host a naive parse lands 8
 *    hours in the past and every monitor would instantly read STALE. Hence
 *    `parseKumaUtc()`, which re-serialises with an explicit Z.
 *  - `monitor.parent` is NULL for container rows of `type = 'group'` and holds
 *    the group id for real monitors. Groups are excluded from alerting (their
 *    status is a rollup of their children, so alerting on both would double-ping
 *    an outage) but their names are kept as the display group.
 *  - Status codes match the public API: 0=DOWN 1=UP 2=PENDING 3=MAINTENANCE.
 *  - Inactive monitors are skipped. Monitor 3 (llama.cpp) is `active = 0` with
 *    its last beat on 2026-10-09; reporting it would be a 17-day-old ghost.
 *  - Unlike the public API, the local rows keep the real `msg`, which is what
 *    makes an outage alert actually useful ("connect ETIMEDOUT" rather than a
 *    blank).
 */

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";

import type { MonitorSnapshot, StatusSource } from "./uptime-kuma.ts";
import { KUMA_STATUS } from "./uptime-kuma.ts";
import type { Logger } from "../utils/logger.ts";

export interface KumaLocalOptions {
  dbPath: string;
  logger: Logger;
  /** Injectable for tests. Defaults to node:sqlite. */
  open?: ((path: string, options: { readOnly: boolean }) => DatabaseSync) | undefined;
}

/** Raised when the Kuma schema is not what this module was written against. */
export class KumaSchemaError extends Error {
  /** Columns found vs expected, for an actionable log line. Never a secret. */
  readonly detail: string | undefined;

  // Assigned explicitly rather than via a parameter property: `erasableSyntaxOnly`
  // bans constructor parameter properties in this project.
  constructor(message: string, detail?: string) {
    super(message);
    this.name = "KumaSchemaError";
    this.detail = detail;
  }
}

const REQUIRED_MONITOR_COLUMNS = ["id", "name", "type", "active", "url", "parent"];
const REQUIRED_HEARTBEAT_COLUMNS = ["monitor_id", "status", "time", "msg", "ping"];

interface MonitorRow {
  id: number | bigint | string;
  name: string | null;
  type: string | null;
  url: string | null;
  active: number | null;
  group_name: string | null;
  status: number | bigint | null;
  beat_time: string | null;
  ping: number | bigint | null;
  msg: string | null;
}

interface RatioRow {
  monitor_id: number | bigint | string;
  total: number | bigint;
  up: number | bigint;
}

/**
 * Parse Kuma's bare UTC date-time into epoch milliseconds.
 *
 * Input looks like `2026-10-26 16:25:07.452`. The space is replaced with `T` and
 * `Z` appended so the value is unambiguously UTC. A numeric input is treated as
 * epoch milliseconds (defensive: Kuma has shipped both shapes across versions).
 */
export function parseKumaUtc(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const text = raw.trim();
  if (text.length === 0) return null;
  if (/^\d+$/.test(text)) {
    const asNumber = Number(text);
    return Number.isFinite(asNumber) ? asNumber : null;
  }
  const normalised = text.includes("T") ? text : text.replace(" ", "T");
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(normalised) ? normalised : `${normalised}Z`;
  const ms = Date.parse(withZone);
  return Number.isNaN(ms) ? null : ms;
}

function toNumber(value: number | bigint | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  return Number.isFinite(n) ? n : null;
}

export class KumaLocalSource implements StatusSource {
  private readonly dbPath: string;
  private readonly log: Logger;
  private readonly open: NonNullable<KumaLocalOptions["open"]>;
  private schemaChecked = false;

  constructor(options: KumaLocalOptions) {
    this.dbPath = options.dbPath;
    this.log = options.logger.child({ component: "kuma-local" });
    this.open = options.open ?? ((path: string, opts: { readOnly: boolean }) => new DatabaseSync(path, opts));
  }

  get isConfigured(): boolean {
    return existsSync(this.dbPath);
  }

  get kind(): "local-db" | "status-page" {
    return "local-db";
  }

  /** Column presence check, run once. Loud on drift — see the module contract. */
  private assertSchema(db: DatabaseSync): void {
    if (this.schemaChecked) return;
    const columnsOf = (table: string): Set<string> => {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
      return new Set(rows.map((r) => String(r.name ?? "")));
    };
    const monitorColumns = columnsOf("monitor");
    const heartbeatColumns = columnsOf("heartbeat");
    for (const column of REQUIRED_MONITOR_COLUMNS) {
      if (!monitorColumns.has(column)) {
        throw new KumaSchemaError(
          `Kuma database schema changed: monitor.${column} is missing`,
          `expected columns: ${REQUIRED_MONITOR_COLUMNS.join(", ")}; found: ${[...monitorColumns].slice(0, 12).join(", ")}…`,
        );
      }
    }
    for (const column of REQUIRED_HEARTBEAT_COLUMNS) {
      if (!heartbeatColumns.has(column)) {
        throw new KumaSchemaError(
          `Kuma database schema changed: heartbeat.${column} is missing`,
          `expected columns: ${REQUIRED_HEARTBEAT_COLUMNS.join(", ")}; found: ${[...heartbeatColumns].slice(0, 12).join(", ")}…`,
        );
      }
    }
    this.schemaChecked = true;
  }

  /**
   * Every active, non-group monitor with its latest heartbeat.
   *
   * The correlated subqueries mirror the dashboard's proven query. Ordering by
   * `parent IS NULL, parent, id` puts group members under their group and
   * orphan monitors last, which is the order `/status` should print.
   */
  async fetchAll(): Promise<MonitorSnapshot[]> {
    if (!existsSync(this.dbPath)) {
      throw new KumaSchemaError(
        `Kuma database not found at ${this.dbPath}`,
        "set INFY_KUMA_DB_PATH to the live kuma.db, or INFY_KUMA_STATUS_SLUG to use the status-page API instead",
      );
    }
    const fetchedMs = Date.now();
    let db: DatabaseSync | undefined;
    try {
      db = this.open(this.dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 5000");
      db.exec("PRAGMA query_only = ON");
      this.assertSchema(db);

      const rows = db.prepare(`
        SELECT
          m.id,
          m.name,
          m.type,
          m.url,
          m.active,
          (SELECT g.name FROM monitor g WHERE g.id = m.parent) AS group_name,
          (SELECT h.status FROM heartbeat h WHERE h.monitor_id = m.id ORDER BY h.time DESC LIMIT 1) AS status,
          (SELECT h.time   FROM heartbeat h WHERE h.monitor_id = m.id ORDER BY h.time DESC LIMIT 1) AS beat_time,
          (SELECT h.ping   FROM heartbeat h WHERE h.monitor_id = m.id ORDER BY h.time DESC LIMIT 1) AS ping,
          (SELECT h.msg    FROM heartbeat h WHERE h.monitor_id = m.id ORDER BY h.time DESC LIMIT 1) AS msg
        FROM monitor m
        WHERE m.active = 1 AND m.type <> 'group'
        ORDER BY m.parent IS NULL, m.parent, m.id
      `).all() as unknown as MonitorRow[];

      // One pass over the last 24 h rather than a per-monitor subquery: the
      // heartbeat table is the largest in the file and Kuma owns the write lock.
      const ratios = new Map<string, { total: number; up: number }>();
      try {
        const ratioRows = db.prepare(`
          SELECT monitor_id, COUNT(*) AS total, SUM(CASE WHEN status = 1 THEN 1 ELSE 0 END) AS up
          FROM heartbeat
          WHERE time >= datetime('now', '-1 day')
          GROUP BY monitor_id
        `).all() as unknown as RatioRow[];
        for (const r of ratioRows) {
          ratios.set(String(r.monitor_id), { total: toNumber(r.total) ?? 0, up: toNumber(r.up) ?? 0 });
        }
      } catch (error) {
        // The ratio is decoration, not signal. Never lose status monitoring over it.
        this.log.debug("24h uptime ratio unavailable", {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      const snapshots: MonitorSnapshot[] = [];
      for (const row of rows) {
        const id = toNumber(row.id);
        if (id === null) continue;
        const beatMs = parseKumaUtc(row.beat_time);
        const ratio = ratios.get(String(id));
        const status = toNumber(row.status);
        snapshots.push({
          id: String(id),
          name: String(row.name ?? `monitor-${String(id)}`),
          url: row.url ?? null,
          type: String(row.type ?? "unknown"),
          groupName: row.group_name ? String(row.group_name) : "Ungrouped",
          // No heartbeat at all is PENDING (never checked), not DOWN. Conflating
          // the two would alert an outage for a monitor nobody has probed yet.
          status: (status ?? KUMA_STATUS.PENDING) as MonitorSnapshot["status"],
          lastBeat: row.beat_time ? String(row.beat_time) : null,
          latencyMs: toNumber(row.ping),
          message: row.msg ?? "",
          uptime24h: ratio && ratio.total > 0 ? Math.round((ratio.up / ratio.total) * 10000) / 100 : null,
          fetchedMs,
          // Extra local-only detail, safe to ignore by generic consumers.
          beatMs,
        } as MonitorSnapshot);
      }
      return snapshots;
    } finally {
      try {
        db?.close();
      } catch {
        /* close is best-effort; the poll result is already in hand */
      }
    }
  }

  async ping(): Promise<{ reachable: boolean; statusPageResolvable: boolean; detail: string }> {
    if (!existsSync(this.dbPath)) {
      return { reachable: false, statusPageResolvable: false, detail: `${this.dbPath} does not exist` };
    }
    let db: DatabaseSync | undefined;
    try {
      db = this.open(this.dbPath, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 5000");
      const row = db.prepare("SELECT COUNT(*) AS n FROM monitor WHERE active = 1").get() as { n?: number | bigint };
      return {
        reachable: true,
        statusPageResolvable: false,
        detail: `kuma.db readable (${String(row?.n ?? "?")} active monitors)`,
      };
    } catch (error) {
      return {
        reachable: false,
        statusPageResolvable: false,
        detail: `kuma.db unreadable: ${error instanceof Error ? error.message : String(error)}`,
      };
    } finally {
      try {
        db?.close();
      } catch {
        /* best-effort */
      }
    }
  }
}
