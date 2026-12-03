/**
 * Repository: ITK live watch (Feature E).
 *
 * Deliberately separate from `monitor_state` / `alert_outbox`. Feature A is
 * driven by Uptime Kuma heartbeats; a probed hostname has no Kuma monitor id and
 * no heartbeat. Sharing the tables would make `/status all` mix two sources with
 * different reliability guarantees.
 *
 * Announcements are queued before delivery (at-least-once), so a crash between
 * "confirmed down" and "posted" replays on the next drain rather than losing the
 * notification.
 */

import type { Database } from "./index.ts";

export type WatchStatus = "up" | "down" | "degraded" | "unknown";

export interface SiteWatchRow {
  host: string;
  url: string;
  source: "seed" | "approved" | "ct";
  enabled: boolean;
  confirmedStatus: WatchStatus;
  pendingStatus: WatchStatus | null;
  pendingCount: number;
  pendingSinceMs: number | null;
  lastStatusCode: number | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  lastCheckedMs: number | null;
  lastChangeMs: number | null;
  updatedMs: number;
}

export interface SiteWatchEvent {
  id: number;
  host: string;
  fromStatus: string;
  toStatus: string;
  reason: string;
  confirmedAtMs: number;
}

export interface SiteWatchAnnouncement {
  id: number;
  host: string;
  kind: "down" | "recovery" | "degraded";
  channelId: string;
  messageId: string | null;
  status: "pending" | "sent" | "failed" | "skipped";
  attempts: number;
  lastError: string | null;
  createdMs: number;
  sentMs: number | null;
  dedupeKey: string;
}

export class SiteWatchRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /** Insert a configured host if unseen; never resets an existing row's state or choice. */
  ensureHost(host: string, url: string, source: SiteWatchRow["source"]): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO site_watch (host, url, source, enabled, confirmed_status, updated_ms)
       VALUES (?,?,?,1,'unknown',?)
       ON CONFLICT(host) DO UPDATE SET url=excluded.url`,
      host,
      url,
      source,
      now,
    );
  }

  setEnabled(host: string, enabled: boolean): boolean {
    const result = this.db.run(
      "UPDATE site_watch SET enabled = ?, updated_ms = ? WHERE host = ?",
      enabled ? 1 : 0,
      Date.now(),
      host,
    );
    return result.changes > 0;
  }

  get(host: string): SiteWatchRow | undefined {
    const row = this.db.get<Record<string, unknown>>("SELECT * FROM site_watch WHERE host = ?", host);
    return row ? rowToWatch(row) : undefined;
  }

  list(includeDisabled = false): SiteWatchRow[] {
    const rows = this.db.all<Record<string, unknown>>(
      includeDisabled
        ? "SELECT * FROM site_watch ORDER BY host"
        : "SELECT * FROM site_watch WHERE enabled = 1 ORDER BY host",
    );
    return rows.map(rowToWatch);
  }

  saveState(state: SiteWatchRow): void {
    this.db.run(
      `INSERT INTO site_watch (
        host, url, source, enabled, confirmed_status, pending_status, pending_count,
        pending_since_ms, last_status_code, last_latency_ms, last_error,
        last_checked_ms, last_change_ms, updated_ms
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(host) DO UPDATE SET
        url=excluded.url, source=excluded.source, enabled=excluded.enabled,
        confirmed_status=excluded.confirmed_status, pending_status=excluded.pending_status,
        pending_count=excluded.pending_count, pending_since_ms=excluded.pending_since_ms,
        last_status_code=excluded.last_status_code, last_latency_ms=excluded.last_latency_ms,
        last_error=excluded.last_error, last_checked_ms=excluded.last_checked_ms,
        last_change_ms=excluded.last_change_ms, updated_ms=excluded.updated_ms`,
      state.host,
      state.url,
      state.source,
      state.enabled ? 1 : 0,
      state.confirmedStatus,
      state.pendingStatus,
      state.pendingCount,
      state.pendingSinceMs,
      state.lastStatusCode,
      state.lastLatencyMs,
      state.lastError,
      state.lastCheckedMs,
      state.lastChangeMs,
      state.updatedMs,
    );
  }

  disable(host: string): boolean {
    const result = this.db.run("UPDATE site_watch SET enabled = 0, updated_ms = ? WHERE host = ?", Date.now(), host);
    return result.changes > 0;
  }

  remove(host: string): boolean {
    const result = this.db.run("DELETE FROM site_watch WHERE host = ?", host);
    return result.changes > 0;
  }

  insertEvent(event: {
    host: string;
    fromStatus: string;
    toStatus: string;
    reason: string;
    confirmedAtMs: number;
  }): number {
    this.db.run(
      `INSERT INTO site_watch_event (host, from_status, to_status, reason, confirmed_at_ms)
       VALUES (?,?,?,?,?)
       ON CONFLICT(host, from_status, to_status, confirmed_at_ms) DO NOTHING`,
      event.host,
      event.fromStatus,
      event.toStatus,
      event.reason,
      event.confirmedAtMs,
    );
    const row = this.db.get<{ id: number }>(
      "SELECT id FROM site_watch_event WHERE host=? AND from_status=? AND to_status=? AND confirmed_at_ms=?",
      event.host,
      event.fromStatus,
      event.toStatus,
      event.confirmedAtMs,
    );
    return Number(row?.id ?? 0);
  }

  recentEvents(host: string, limit = 10): SiteWatchEvent[] {
    return this.db
      .all<Record<string, unknown>>(
        "SELECT * FROM site_watch_event WHERE host = ? ORDER BY id DESC LIMIT ?",
        host,
        limit,
      )
      .map(rowToEvent);
  }

  enqueueAnnouncement(input: {
    host: string;
    kind: SiteWatchAnnouncement["kind"];
    channelId: string;
    dedupeKey: string;
    createdMs: number;
  }): void {
    this.db.run(
      `INSERT INTO site_watch_announcement (host, kind, channel_id, status, attempts, created_ms, dedupe_key)
       VALUES (?,?,?,'pending',0,?,?)
       ON CONFLICT(dedupe_key) DO NOTHING`,
      input.host,
      input.kind,
      input.channelId,
      input.createdMs,
      input.dedupeKey,
    );
  }

  pendingAnnouncements(limit = 20): SiteWatchAnnouncement[] {
    return this.db
      .all<Record<string, unknown>>(
        "SELECT * FROM site_watch_announcement WHERE status = 'pending' ORDER BY id LIMIT ?",
        limit,
      )
      .map(rowToAnnouncement);
  }

  markAnnouncementSent(id: number, messageId: string | null, sentMs: number): void {
    this.db.run(
      "UPDATE site_watch_announcement SET status='sent', message_id=?, sent_ms=? WHERE id=?",
      messageId,
      sentMs,
      id,
    );
  }

  markAnnouncementSkipped(id: number, reason: string): void {
    this.db.run("UPDATE site_watch_announcement SET status='skipped', last_error=? WHERE id=?", reason, id);
  }

  requeueAnnouncement(id: number, error: string, attempts: number): void {
    this.db.run(
      "UPDATE site_watch_announcement SET status='pending', last_error=?, attempts=? WHERE id=?",
      error,
      attempts,
      id,
    );
  }
}

function rowToWatch(row: Record<string, unknown>): SiteWatchRow {
  return {
    host: String(row.host),
    url: String(row.url),
    source: String(row.source ?? "seed") as SiteWatchRow["source"],
    enabled: Number(row.enabled ?? 1) !== 0,
    confirmedStatus: String(row.confirmed_status ?? "unknown") as WatchStatus,
    pendingStatus: row.pending_status !== null && row.pending_status !== undefined ? (String(row.pending_status) as WatchStatus) : null,
    pendingCount: Number(row.pending_count ?? 0),
    pendingSinceMs: row.pending_since_ms !== null && row.pending_since_ms !== undefined ? Number(row.pending_since_ms) : null,
    lastStatusCode: row.last_status_code !== null && row.last_status_code !== undefined ? Number(row.last_status_code) : null,
    lastLatencyMs: row.last_latency_ms !== null && row.last_latency_ms !== undefined ? Number(row.last_latency_ms) : null,
    lastError: row.last_error !== null && row.last_error !== undefined ? String(row.last_error) : null,
    lastCheckedMs: row.last_checked_ms !== null && row.last_checked_ms !== undefined ? Number(row.last_checked_ms) : null,
    lastChangeMs: row.last_change_ms !== null && row.last_change_ms !== undefined ? Number(row.last_change_ms) : null,
    updatedMs: Number(row.updated_ms ?? 0),
  };
}

function rowToEvent(row: Record<string, unknown>): SiteWatchEvent {
  return {
    id: Number(row.id),
    host: String(row.host),
    fromStatus: String(row.from_status),
    toStatus: String(row.to_status),
    reason: String(row.reason ?? ""),
    confirmedAtMs: Number(row.confirmed_at_ms),
  };
}

function rowToAnnouncement(row: Record<string, unknown>): SiteWatchAnnouncement {
  return {
    id: Number(row.id),
    host: String(row.host),
    kind: String(row.kind) as SiteWatchAnnouncement["kind"],
    channelId: String(row.channel_id),
    messageId: row.message_id !== null && row.message_id !== undefined ? String(row.message_id) : null,
    status: String(row.status) as SiteWatchAnnouncement["status"],
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error !== null && row.last_error !== undefined ? String(row.last_error) : null,
    createdMs: Number(row.created_ms),
    sentMs: row.sent_ms !== null && row.sent_ms !== undefined ? Number(row.sent_ms) : null,
    dedupeKey: String(row.dedupe_key),
  };
}
