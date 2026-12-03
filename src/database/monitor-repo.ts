/**
 * Repository: monitor state persistence.
 *
 * Design: the bot polls Kuma, compares the latest heartbeat against the stored
 * `confirmed_status`, detects transitions, counts confirmations, and writes both
 * the updated state and transition events. Restart-safe: if the process dies mid-
 * confirmation, the next start resumes from `monitor_state` exactly where it left off.
 */

import type { Database } from "./index.ts";

export interface MonitorState {
  monitorId: string;
  displayName: string;
  url: string | null;
  /** The status the bot has announced to Discord: 'up' | 'down' | 'unknown' | 'maintenance'. */
  confirmedStatus: "up" | "down" | "unknown" | "maintenance";
  /** The status seen in the most recent poll (may include 'pending'). */
  observedStatus: "up" | "down" | "pending" | "maintenance" | "unknown";
  lastBeatMs: number | null;
  lastLatencyMs: number | null;
  lastMessage: string | null;
  /** If non-null, a transition is in progress toward this status. */
  pendingStatus: string | null;
  /** How many consecutive observations support the pending transition. */
  pendingCount: number;
  /** When the pending transition was first observed. */
  pendingSinceMs: number | null;
  /** True when the last heartbeat is older than the stale threshold. */
  stale: boolean;
  /** True when we could not reach Kuma to poll this monitor. */
  unreachable: boolean;
  /** 24-hour uptime percentage (0-100), if Kuma provides it. */
  uptimePct24h: number | null;
  /** Wall time of the last Kuma heartbeat/status response. */
  sourceUpdatedMs: number | null;
  /** Wall time we last wrote this row. */
  updatedMs: number;
}

export interface MonitorEvent {
  id: number;
  monitorId: string;
  fromStatus: string;
  toStatus: string;
  confirmed: boolean;
  reason: string;
  observedAtMs: number;
  confirmedAtMs: number | null;
}

export interface AlertOutbox {
  id: number;
  monitorId: string;
  eventId: number | null;
  kind: "down" | "recovery" | "stale" | "unreachable";
  payloadJson: string;
  status: "pending" | "sent" | "failed" | "skipped";
  attempts: number;
  lastError: string | null;
  createdMs: number;
  sentMs: number | null;
  dedupeKey: string;
}

export class MonitorRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  getState(monitorId: string): MonitorState | undefined {
    const row = this.db.get<Record<string, unknown>>(
      "SELECT * FROM monitor_state WHERE monitor_id = ?",
      monitorId,
    );
    return row ? rowToState(row) : undefined;
  }

  getAllStates(): MonitorState[] {
    const rows = this.db.all<Record<string, unknown>>("SELECT * FROM monitor_state ORDER BY display_name");
    return rows.map(rowToState);
  }

  upsertState(state: MonitorState): void {
    this.db.run(
      `INSERT INTO monitor_state (
        monitor_id, display_name, url, confirmed_status, observed_status,
        last_beat_ms, last_latency_ms, last_message,
        pending_status, pending_count, pending_since_ms,
        stale, unreachable, uptime_pct_24h, source_updated_ms, updated_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(monitor_id) DO UPDATE SET
        display_name=excluded.display_name, url=excluded.url,
        confirmed_status=excluded.confirmed_status, observed_status=excluded.observed_status,
        last_beat_ms=excluded.last_beat_ms, last_latency_ms=excluded.last_latency_ms, last_message=excluded.last_message,
        pending_status=excluded.pending_status, pending_count=excluded.pending_count, pending_since_ms=excluded.pending_since_ms,
        stale=excluded.stale, unreachable=excluded.unreachable,
        uptime_pct_24h=excluded.uptime_pct_24h, source_updated_ms=excluded.source_updated_ms, updated_ms=excluded.updated_ms`,
      state.monitorId,
      state.displayName,
      state.url,
      state.confirmedStatus,
      state.observedStatus,
      state.lastBeatMs,
      state.lastLatencyMs,
      state.lastMessage,
      state.pendingStatus,
      state.pendingCount,
      state.pendingSinceMs,
      state.stale ? 1 : 0,
      state.unreachable ? 1 : 0,
      state.uptimePct24h,
      state.sourceUpdatedMs,
      state.updatedMs,
    );
  }

  insertEvent(event: Omit<MonitorEvent, "id">): number {
    // Poll retries can observe the same state at the same millisecond (for
    // example, after a supervisor starts a replacement while the old process
    // is exiting). The schema key is intentionally idempotent; do not turn that
    // harmless duplicate into a process-fatal SQLite exception.
    this.db.run(
      `INSERT INTO monitor_event (monitor_id, from_status, to_status, confirmed, reason, observed_at_ms, confirmed_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(monitor_id, from_status, to_status, observed_at_ms) DO NOTHING`,
      event.monitorId,
      event.fromStatus,
      event.toStatus,
      event.confirmed ? 1 : 0,
      event.reason,
      event.observedAtMs,
      event.confirmedAtMs,
    );
    const row = this.db.get<{ id: number }>(
      `SELECT id FROM monitor_event
       WHERE monitor_id = ? AND from_status = ? AND to_status = ? AND observed_at_ms = ?`,
      event.monitorId,
      event.fromStatus,
      event.toStatus,
      event.observedAtMs,
    );
    if (!row) throw new Error("monitor event insert did not produce an id");
    return Number(row.id);
  }

  getRecentEvents(monitorId: string, limit: number): MonitorEvent[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM monitor_event WHERE monitor_id = ? ORDER BY id DESC LIMIT ?",
      monitorId,
      limit,
    );
    return rows.map(rowToEvent);
  }

  insertAlert(alert: Omit<AlertOutbox, "id">): number {
    const result = this.db.run(
      `INSERT INTO alert_outbox (monitor_id, event_id, kind, payload_json, status, attempts, last_error, created_ms, sent_ms, dedupe_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      alert.monitorId,
      alert.eventId,
      alert.kind,
      alert.payloadJson,
      alert.status,
      alert.attempts,
      alert.lastError,
      alert.createdMs,
      alert.sentMs,
      alert.dedupeKey,
    );
    return Number(result.lastInsertRowid);
  }

  getPendingAlerts(limit: number): AlertOutbox[] {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT * FROM alert_outbox WHERE status = 'pending' ORDER BY id LIMIT ?",
      limit,
    );
    return rows.map(rowToAlert);
  }

  markAlertSent(id: number, sentMs: number): void {
    this.db.run("UPDATE alert_outbox SET status = 'sent', sent_ms = ? WHERE id = ?", sentMs, id);
  }

  markAlertFailed(id: number, error: string, attempts: number): void {
    this.db.run(
      "UPDATE alert_outbox SET status = 'failed', last_error = ?, attempts = ? WHERE id = ?",
      error,
      attempts,
      id,
    );
  }

  markAlertSkipped(id: number): void {
    this.db.run("UPDATE alert_outbox SET status = 'skipped' WHERE id = ?", id);
  }

  /**
   * Keep an alert pending so a later drain retries it. Delivery is
   * at-least-once: a transient Discord failure must not silently drop an
   * outage alert, and it must not be marked failed on the first stumble.
   */
  requeueAlert(id: number, error: string, attempts: number): void {
    this.db.run(
      "UPDATE alert_outbox SET status = 'pending', last_error = ?, attempts = ? WHERE id = ?",
      error,
      attempts,
      id,
    );
  }

  /** Count alerts by disposition — used by `/status` health reporting and tests. */
  alertCounts(): Record<string, number> {
    const rows = this.db.all<{ status: string; n: number }>(
      "SELECT status, COUNT(*) AS n FROM alert_outbox GROUP BY status",
    );
    const out: Record<string, number> = {};
    for (const row of rows) out[String(row.status)] = Number(row.n);
    return out;
  }
}

function rowToState(row: Record<string, unknown>): MonitorState {
  return {
    monitorId: String(row.monitor_id),
    displayName: String(row.display_name),
    url: row.url !== null ? String(row.url) : null,
    confirmedStatus: String(row.confirmed_status) as MonitorState["confirmedStatus"],
    observedStatus: String(row.observed_status) as MonitorState["observedStatus"],
    lastBeatMs: row.last_beat_ms !== null ? Number(row.last_beat_ms) : null,
    lastLatencyMs: row.last_latency_ms !== null ? Number(row.last_latency_ms) : null,
    lastMessage: row.last_message !== null ? String(row.last_message) : null,
    pendingStatus: row.pending_status !== null ? String(row.pending_status) : null,
    pendingCount: Number(row.pending_count ?? 0),
    pendingSinceMs: row.pending_since_ms !== null ? Number(row.pending_since_ms) : null,
    stale: Number(row.stale ?? 0) !== 0,
    unreachable: Number(row.unreachable ?? 0) !== 0,
    uptimePct24h: row.uptime_pct_24h !== null ? Number(row.uptime_pct_24h) : null,
    sourceUpdatedMs: row.source_updated_ms !== null ? Number(row.source_updated_ms) : null,
    updatedMs: Number(row.updated_ms),
  };
}

function rowToEvent(row: Record<string, unknown>): MonitorEvent {
  return {
    id: Number(row.id),
    monitorId: String(row.monitor_id),
    fromStatus: String(row.from_status),
    toStatus: String(row.to_status),
    confirmed: Number(row.confirmed ?? 0) !== 0,
    reason: String(row.reason ?? ""),
    observedAtMs: Number(row.observed_at_ms),
    confirmedAtMs: row.confirmed_at_ms !== null ? Number(row.confirmed_at_ms) : null,
  };
}

function rowToAlert(row: Record<string, unknown>): AlertOutbox {
  return {
    id: Number(row.id),
    monitorId: String(row.monitor_id),
    eventId: row.event_id !== null ? Number(row.event_id) : null,
    kind: String(row.kind) as AlertOutbox["kind"],
    payloadJson: String(row.payload_json),
    status: String(row.status) as AlertOutbox["status"],
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error !== null ? String(row.last_error) : null,
    createdMs: Number(row.created_ms),
    sentMs: row.sent_ms !== null ? Number(row.sent_ms) : null,
    dedupeKey: String(row.dedupe_key),
  };
}
