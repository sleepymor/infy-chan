/**
 * Monitor state tracker — confirmation logic and transition detection.
 *
 * Prevents flapping: a single DOWN observation does not trigger an alert. The bot
 * waits for `confirmCount` consecutive observations of the same status before
 * announcing the transition. If the status flips back before confirmation, the
 * pending transition is abandoned.
 *
 * Stale detection: when the most recent heartbeat is older than `staleAfterMs`,
 * the monitor is marked STALE (distinct from DOWN — Kuma itself is silent, not
 * the target service explicitly failing).
 *
 * Unreachable: when the Kuma client throws (network, timeout, 5xx), the monitor
 * is marked UNREACHABLE (we cannot even ask Kuma about it). This is transient and
 * does not trigger a transition alert unless it persists.
 *
 * All state updates and event inserts happen inside a single transaction so a
 * mid-poll crash never leaves the DB inconsistent.
 */

import type { MonitorSnapshot } from "./uptime-kuma.ts";
import { normalizeStatus } from "./uptime-kuma.ts";
import type { MonitorState } from "../database/monitor-repo.ts";
import type { MonitorRepo } from "../database/monitor-repo.ts";
import type { Database } from "../database/index.ts";

export interface TrackerConfig {
  confirmCount: number;
  confirmWindowMs: number;
  staleAfterMs: number;
}

export interface TransitionEvent {
  monitorId: string;
  fromStatus: "up" | "down" | "unknown" | "maintenance";
  toStatus: "up" | "down" | "unknown" | "maintenance";
  confirmedAtMs: number;
  reason: string;
}

export class MonitorTracker {
  private readonly repo: MonitorRepo;
  private readonly config: TrackerConfig;
  private readonly db: Database;

  constructor(db: Database, repo: MonitorRepo, config: TrackerConfig) {
    this.db = db;
    this.repo = repo;
    this.config = config;
  }

  /**
   * Process a fresh snapshot from Kuma, update the stored state, detect transitions.
   * Returns confirmed transitions (ready to alert) and a flag indicating whether any
   * monitor is in a pending state (caller should re-poll sooner).
   *
   * The whole update is one transaction. Without that, a crash between the event
   * insert and the state write would leave the outbox holding an alert for a
   * transition the state row does not know about, and the next poll would raise it
   * again as a fresh event — a duplicate ping to the outage role.
   */
  processSnapshot(
    snapshot: MonitorSnapshot,
  ): { transitions: TransitionEvent[]; hasPending: boolean } {
    return this.db.transaction(() => this.applySnapshot(snapshot));
  }

  private applySnapshot(
    snapshot: MonitorSnapshot,
  ): { transitions: TransitionEvent[]; hasPending: boolean } {
    const nowMs = Date.now();
    const stored = this.repo.getState(snapshot.id);
    const transitions: TransitionEvent[] = [];

    // Normalize the snapshot into our state model.
    const observedStatus = normalizeStatus(snapshot.status);
    const stale = this.isStale(snapshot, nowMs);
    const newState: MonitorState = stored
      ? { ...stored }
      : {
          monitorId: snapshot.id,
          displayName: snapshot.name,
          url: snapshot.url,
          confirmedStatus: "unknown",
          observedStatus: "unknown",
          lastBeatMs: null,
          lastLatencyMs: null,
          lastMessage: null,
          pendingStatus: null,
          pendingCount: 0,
          pendingSinceMs: null,
          stale: false,
          unreachable: false,
          uptimePct24h: null,
          sourceUpdatedMs: null,
          updatedMs: nowMs,
        };

    newState.displayName = snapshot.name;
    newState.url = snapshot.url;
    newState.observedStatus = observedStatus;
    // Prefer the epoch the source already computed. The local-DB route returns
    // Kuma's bare `YYYY-MM-DD HH:MM:SS.mmm`, which is UTC but carries no zone
    // marker; a naive Date.parse reads it as LOCAL time and lands 8 hours in the
    // past on this host, marking every single monitor STALE within one poll.
    const beatFromSource = snapshot.beatMs;
    if (beatFromSource !== undefined && beatFromSource !== null) {
      newState.lastBeatMs = beatFromSource;
    } else if (snapshot.lastBeat) {
      newState.lastBeatMs = parseBeatTime(snapshot.lastBeat);
    }
    newState.lastLatencyMs = snapshot.latencyMs;
    newState.lastMessage = snapshot.message;
    newState.stale = stale;
    newState.unreachable = false;
    newState.uptimePct24h = snapshot.uptime24h;
    newState.sourceUpdatedMs = snapshot.fetchedMs;
    newState.updatedMs = nowMs;

    // Transition logic: if observed ≠ confirmed, start or continue a pending transition.
    if (observedStatus !== newState.confirmedStatus && observedStatus !== "pending") {
      if (newState.pendingStatus === observedStatus) {
        // Same pending status — increment the count.
        newState.pendingCount += 1;
        if (newState.pendingCount >= this.config.confirmCount) {
          // Confirmed! Announce the transition.
          const eventId = this.repo.insertEvent({
            monitorId: snapshot.id,
            fromStatus: newState.confirmedStatus,
            toStatus: observedStatus,
            confirmed: true,
            reason: this.transitionReason(newState.confirmedStatus, observedStatus, snapshot),
            observedAtMs: newState.pendingSinceMs ?? nowMs,
            confirmedAtMs: nowMs,
          });
          transitions.push({
            monitorId: snapshot.id,
            fromStatus: newState.confirmedStatus,
            toStatus: observedStatus,
            confirmedAtMs: nowMs,
            reason: this.transitionReason(newState.confirmedStatus, observedStatus, snapshot),
          });
          // Queue the alert. The dedupe key is derived from the event id, not the
          // wall clock: a crash between here and delivery must re-send the SAME
          // outbox row, not create a second one and double-ping the channel.
          const kind = this.alertKind(newState.confirmedStatus, observedStatus);
          if (kind) {
            this.repo.insertAlert({
              monitorId: snapshot.id,
              eventId,
              kind,
              payloadJson: JSON.stringify({
                monitorId: snapshot.id,
                displayName: snapshot.name,
                url: snapshot.url,
                fromStatus: newState.confirmedStatus,
                toStatus: observedStatus,
                confirmedAtMs: nowMs,
                // Advisory context for the (optional) narration pass. Both are
                // informational; the alert itself does not depend on them.
                lastMessage: snapshot.message ?? null,
                lastLatencyMs: snapshot.latencyMs ?? null,
              }),
              status: "pending",
              attempts: 0,
              lastError: null,
              createdMs: nowMs,
              sentMs: null,
              dedupeKey: `${snapshot.id}:${eventId}`,
            });
          }
          newState.confirmedStatus = observedStatus;
          newState.pendingStatus = null;
          newState.pendingCount = 0;
          newState.pendingSinceMs = null;
        }
      } else {
        // New pending status — reset the counter.
        this.repo.insertEvent({
          monitorId: snapshot.id,
          fromStatus: newState.confirmedStatus,
          toStatus: observedStatus,
          confirmed: false,
          reason: `observing ${observedStatus} (confirmation pending)`,
          observedAtMs: nowMs,
          confirmedAtMs: null,
        });
        newState.pendingStatus = observedStatus;
        newState.pendingCount = 1;
        newState.pendingSinceMs = nowMs;
      }
    } else if (observedStatus === newState.confirmedStatus) {
      // Observation matches confirmed state — clear any pending transition.
      if (newState.pendingStatus !== null) {
        this.repo.insertEvent({
          monitorId: snapshot.id,
          fromStatus: newState.confirmedStatus,
          toStatus: newState.pendingStatus,
          confirmed: false,
          reason: "pending transition abandoned (returned to confirmed state)",
          observedAtMs: nowMs,
          confirmedAtMs: null,
        });
      }
      newState.pendingStatus = null;
      newState.pendingCount = 0;
      newState.pendingSinceMs = null;
    }

    this.repo.upsertState(newState);
    return { transitions, hasPending: newState.pendingStatus !== null };
  }

  /**
   * Mark a monitor unreachable when we failed to poll Kuma itself (distinct from
   * the monitor being DOWN — we don't know its state at all).
   */
  markUnreachable(monitorId: string, reason: string): void {
    const nowMs = Date.now();
    this.db.transaction(() => {
      const stored = this.repo.getState(monitorId);
      if (!stored) return; // Never seen before; can't mark it unreachable until we have baseline state.
      this.repo.upsertState({ ...stored, unreachable: true, updatedMs: nowMs });
      this.repo.insertEvent({
        monitorId,
        fromStatus: stored.confirmedStatus,
        toStatus: stored.confirmedStatus,
        confirmed: false,
        reason: `unreachable: ${reason}`,
        observedAtMs: nowMs,
        confirmedAtMs: null,
      });
    });
  }

  private isStale(snapshot: MonitorSnapshot, nowMs: number): boolean {
    const beatMs =
      snapshot.beatMs !== undefined && snapshot.beatMs !== null
        ? snapshot.beatMs
        : snapshot.lastBeat
          ? parseBeatTime(snapshot.lastBeat)
          : null;
    if (beatMs === null) return false;
    // A beat from the future means the two clocks disagree, not that the service
    // is fine. Treat it as stale so the UI says "unknown" instead of lying.
    if (beatMs - nowMs > 120_000) return true;
    return nowMs - beatMs > this.config.staleAfterMs;
  }

  private transitionReason(
    from: string,
    to: string,
    snapshot: MonitorSnapshot,
  ): string {
    const parts: string[] = [`${from} → ${to}`];
    if (snapshot.message && snapshot.message.trim().length > 0) {
      parts.push(`(${snapshot.message.trim()})`);
    }
    if (snapshot.latencyMs !== null) {
      parts.push(`latency ${snapshot.latencyMs}ms`);
    }
    return parts.join(" ");
  }

  private alertKind(
    from: string,
    to: string,
  ): "down" | "recovery" | "stale" | "unreachable" | null {
    if (to === "down") return "down";
    if (from === "down" && to === "up") return "recovery";
    if (to === "maintenance") return null; // Maintenance is announced but not an "alert".
    if (from === "up" && to === "unknown") return "unreachable";
    return null;
  }
}

/**
 * Parse a heartbeat timestamp to UTC epoch milliseconds.
 *
 * Both sources emit bare date-times (no `Z`), and JavaScript's `Date.parse` gives
 * those LOCAL-time semantics per ES spec. On a GMT+8 host that silently shifts
 * every beat 8 hours into the past. A zone is therefore appended whenever the
 * input lacks one. Numeric input is taken as epoch milliseconds.
 */
export function parseBeatTime(time: string | number): number | null {
  if (typeof time === "number") return Number.isFinite(time) ? time : null;
  const text = time.trim();
  if (text.length === 0) return null;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }
  const normalised = text.includes("T") ? text : text.replace(" ", "T");
  const withZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(normalised) ? normalised : `${normalised}Z`;
  const ms = Date.parse(withZone);
  return Number.isNaN(ms) ? null : ms;
}
