/**
 * Feature A — ITK service monitoring orchestration.
 *
 * Sits between the Kuma client, the state machine, the outbox, and the publisher.
 * Owns three concerns that no single one of those layers can own alone:
 *
 *  1. Poll cadence. A normal cycle runs on `STATUS_POLL_INTERVAL_MS`. When any
 *     monitor has an unconfirmed transition in flight, the next cycle is pulled
 *     forward to `STATUS_CONFIRM_WINDOW_MS` so a real outage is confirmed quickly
 *     instead of after a full minute.
 *  2. Baseline silence. On the very first sight of a monitor we adopt its status
 *     without alerting. Announcing "LMS is DOWN" minutes after a bot restart, for
 *     an outage that has been ongoing all week, is noise — the state is recorded
 *     quietly and only genuine later changes ping anyone.
 *  3. Delivery. Alerts live in `alert_outbox` before they reach Discord, so a
 *     Discord outage or a crash between "detected" and "sent" replays on the next
 *     drain rather than losing the notification.
 *
 * Nothing here modifies Uptime Kuma. Read-only status-page HTTP calls only.
 */

import type { Logger } from "../utils/logger.ts";
import type { StatusSource, KumaConfigError } from "../services/uptime-kuma.ts";
import { normalizeStatus } from "../services/uptime-kuma.ts";
import type { MonitorSnapshot } from "../services/uptime-kuma.ts";
import { MonitorTracker } from "../services/monitor-tracker.ts";
import type { TransitionEvent } from "../services/monitor-tracker.ts";
import type { MonitorRepo, MonitorState, AlertOutbox } from "../database/monitor-repo.ts";
import type { Database } from "../database/index.ts";
import type { ChannelSender, OutgoingEmbed } from "../discord/publisher.ts";
import { EMBED_COLORS } from "../discord/publisher.ts";
import { statusEmoji, clamp, sanitizeMentionText } from "../utils/format.ts";
import { timeAgo } from "../utils/time.ts";
import { OUTAGE_LINE, RECOVERY_LINE } from "../data/persona.ts";
import type { IncidentBriefInput } from "../services/llm-prompts.ts";

export interface StatusFeatureOptions {
  /** Either the status-page API or the read-only local DB. See StatusSource. */
  kuma: StatusSource;
  db: Database;
  repo: MonitorRepo;
  tracker: MonitorTracker;
  sender: ChannelSender;
  alertChannelId: string | null;
  /**
   * Runtime override for the alert channel (`/settings channel alerts #x`).
   * Called at send time so a channel change needs no restart.
   */
  resolveAlertChannel?: (() => string | null) | undefined;
  /**
   * Optional advisory narration. Resolves to prose or null; never throws, and
   * never delays the deterministic alert. Implemented by the LLM client.
   */
  narrate?: ((input: IncidentBriefInput) => Promise<string | null>) | undefined;
  /**
   * Monitor names/ids allowed to post transition alerts. Empty or omitted means
   * every monitor. State tracking still runs for excluded monitors so `/status`
   * stays accurate; only the Discord announcement is suppressed.
   */
  announceAllowlist?: readonly string[] | undefined;
  outageRoleId: string | null;
  logger: Logger;
  /** Seconds since the last forced refresh, per user id. Enforced by the command layer. */
  refreshCooldownMs: number;
  /** Re-check delay for an unconfirmed transition; also the accelerated poll gap. */
  confirmWindowMs: number;
  nowMs?: () => number;
}

export interface PollResult {
  ok: boolean;
  monitors: number;
  transitions: TransitionEvent[];
  alertsDelivered: number;
  alertsFailed: number;
  /** Set when Kuma itself could not be reached or is misconfigured. */
  error: string | null;
  /** True when the poll was skipped because no status page is configured. */
  dormant: boolean;
  nextPollInMs: number | null;
}

export interface StatusOverview {
  generatedMs: number;
  source: "kuma-status-page" | "cached-state" | "none";
  stale: boolean;
  monitors: MonitorState[];
  fetchedMs: number | null;
  error: string | null;
}

const DOWN_LIKE = new Set(["down"]);
const UP_LIKE = new Set(["up"]);

export class StatusFeature {
  private readonly options: StatusFeatureOptions;
  private readonly nowMs: () => number;
  /** Latest successful snapshot, so `/status` never has to hit Kuma on its own. */
  private lastSnapshot: MonitorSnapshot[] | null = null;
  private lastPollMs: number | null = null;
  private lastError: string | null = null;
  private baselined = false;
  private polling = false;

  constructor(options: StatusFeatureOptions) {
    this.options = options;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get configured(): boolean {
    return this.options.kuma.isConfigured;
  }

  get health(): { lastPollMs: number | null; lastError: string | null; monitors: number; baselined: boolean } {
    return {
      lastPollMs: this.lastPollMs,
      lastError: this.lastError,
      monitors: this.lastSnapshot?.length ?? 0,
      baselined: this.baselined,
    };
  }

  /**
   * One poll cycle. Never throws: a failing upstream degrades to a recorded error
   * plus a `markUnreachable` pass, because a monitoring bot that dies when the
   * thing it monitors dies is worse than useless.
   */
  async pollOnce(reason: string): Promise<PollResult> {
    if (this.polling) {
      return {
        ok: false,
        monitors: 0,
        transitions: [],
        alertsDelivered: 0,
        alertsFailed: 0,
        error: "a poll is already in flight",
        dormant: false,
        nextPollInMs: null,
      };
    }
    this.polling = true;
    try {
      return await this.runPoll(reason);
    } finally {
      this.polling = false;
    }
  }

  private async runPoll(reason: string): Promise<PollResult> {
    const { kuma, tracker, repo, logger } = this.options;
    const now = this.nowMs();

    if (!kuma.isConfigured) {
      // Explicitly dormant: we do not guess slugs and we do not fall back to
      // badge endpoints (they answer N/A for every monitor on this instance).
      return {
        ok: false,
        monitors: 0,
        transitions: [],
        alertsDelivered: 0,
        alertsFailed: 0,
        error: "INFY_KUMA_STATUS_SLUG is not set",
        dormant: true,
        nextPollInMs: null,
      };
    }

    let snapshots: MonitorSnapshot[];
    try {
      snapshots = await kuma.fetchAll();
    } catch (error) {
      const message = describeKumaError(error);
      this.lastError = message;
      this.lastPollMs = now;
      if (isConfigError(error)) {
        logger.warn("kuma status page misconfigured; polling dormant", { error: message });
        return {
          ok: false,
          monitors: 0,
          transitions: [],
          alertsDelivered: 0,
          alertsFailed: 0,
          error: message,
          dormant: true,
          nextPollInMs: null,
        };
      }
      logger.warn("kuma poll failed", { reason, error: message });
      // Keep the last known states visible, but stop presenting them as live.
      for (const state of repo.getAllStates()) tracker.markUnreachable(state.monitorId, message);
      const delivered = await this.drainAlerts();
      return {
        ok: false,
        monitors: 0,
        transitions: [],
        alertsDelivered: delivered.delivered,
        alertsFailed: delivered.failed,
        error: message,
        dormant: false,
        nextPollInMs: null,
      };
    }

    this.lastSnapshot = snapshots;
    this.lastPollMs = now;
    this.lastError = null;

    const transitions: TransitionEvent[] = [];
    let hasPending = false;
    for (const snapshot of snapshots) {
      const stored = repo.getState(snapshot.id);
      if (!stored) {
        // First contact with this monitor: adopt its status silently. We seed the
        // confirmed state directly so the tracker's next poll compares against a
        // real baseline instead of announcing "unknown → up" for every monitor.
        tracker.processSnapshot(snapshot);
        const after = repo.getState(snapshot.id);
        if (after) {
          repo.upsertState({
            ...after,
            confirmedStatus: normalizeConfirmed(snapshot),
            pendingStatus: null,
            pendingCount: 0,
            pendingSinceMs: null,
          });
        }
        continue;
      }
      const result = tracker.processSnapshot(snapshot);
      transitions.push(...result.transitions);
      if (result.hasPending) hasPending = true;
    }
    this.baselined = true;

    const delivered = await this.drainAlerts();
    if (transitions.length > 0) {
      logger.info("status transitions confirmed", {
        count: transitions.length,
        monitors: transitions.map((t) => t.monitorId).join(","),
      });
    }

    return {
      ok: true,
      monitors: snapshots.length,
      transitions,
      alertsDelivered: delivered.delivered,
      alertsFailed: delivered.failed,
      error: null,
      dormant: false,
      // A pending transition pulls the next cycle forward so a real outage is
      // confirmed in seconds rather than after a full poll interval.
      nextPollInMs: hasPending ? this.confirmWindowMs() : null,
    };
  }

  private confirmWindowMs(): number {
    return this.options.confirmWindowMs;
  }

  /**
   * The allowlist matches a monitor id exactly or a case-insensitive substring of
   * its display name, so operators can write either `11` or `LMS - ITK`.
   */
  private isAnnounceable(monitorId: string, displayName: string): boolean {
    const allowlist = this.options.announceAllowlist;
    if (!allowlist || allowlist.length === 0) return true;
    const name = displayName.toLowerCase();
    return allowlist.some((entry) => entry === monitorId || name.includes(entry.toLowerCase()));
  }

  /**
   * Deliver every pending outbox row. Called after each poll and on startup so a
   * crash mid-delivery replays rather than drops the alert.
   */
  async drainAlerts(): Promise<{ delivered: number; failed: number; skipped: number }> {
    const { repo, sender, outageRoleId, logger } = this.options;
    const alertChannelId = this.options.resolveAlertChannel?.() ?? this.options.alertChannelId;
    const out = { delivered: 0, failed: 0, skipped: 0 };
    if (!alertChannelId) {
      const pending = repo.getPendingAlerts(50);
      if (pending.length > 0) {
        logger.warn("alerts pending but no alert channel is configured; leaving them queued", {
          pending: pending.length,
        });
      }
      out.skipped = pending.length;
      return out;
    }

    const pending = repo.getPendingAlerts(50);
    for (const alert of pending) {
      const payload = parseAlertPayload(alert);
      if (!payload) {
        repo.markAlertSkipped(alert.id);
        out.skipped += 1;
        continue;
      }
      if (!this.isAnnounceable(payload.monitorId, payload.displayName)) {
        repo.markAlertSkipped(alert.id);
        out.skipped += 1;
        logger.debug("alert skipped by announce allowlist", {
          monitor: payload.displayName,
          monitorId: payload.monitorId,
          kind: alert.kind,
        });
        continue;
      }
      const embed = alertEmbed(payload, this.options);
      const result = await sender.send(alertChannelId, {
        embeds: [embed],
        // Only an outage pings the role; a recovery is informational.
        mentionRoleId: payload.toStatus === "down" ? outageRoleId : null,
      });
      if (result.ok) {
        repo.markAlertSent(alert.id, this.nowMs());
        out.delivered += 1;
        logger.info("alert delivered", { monitor: payload.displayName, kind: alert.kind, messageId: result.messageId });
        if (result.messageId) void this.appendBrief(alertChannelId, result.messageId, payload, embed);
      } else if (result.skipped) {
        // Test mode / buffered: the pipeline ran, the send was intentionally withheld.
        repo.markAlertSkipped(alert.id);
        out.skipped += 1;
      } else {
        // At-least-once: keep it pending so the next drain retries it.
        repo.requeueAlert(alert.id, result.error ?? "send failed", alert.attempts + 1);
        out.failed += 1;
        logger.warn("alert delivery failed; will retry", {
          monitor: payload.displayName,
          kind: alert.kind,
          error: result.error,
        });
      }
    }
    return out;
  }

  /**
   * Advisory narration is appended *after* the deterministic alert has been
   * delivered. If the local model is slow, wedged, or disabled, the alert is
   * already in the channel and nothing here changes its content or timing.
   */
  private async appendBrief(
    channelId: string,
    messageId: string,
    payload: AlertPayloadShape,
    baseEmbed: OutgoingEmbed,
  ): Promise<void> {
    const narrate = this.options.narrate;
    if (!narrate) return;
    let brief: string | null = null;
    try {
      brief = await narrate({
        monitor: payload.displayName,
        fromStatus: payload.fromStatus,
        toStatus: payload.toStatus,
        message: payload.lastMessage,
        latencyMs: payload.lastLatencyMs,
        confirmedAtMs: payload.confirmedAtMs,
      });
    } catch (error) {
      this.options.logger.warn("alert narration failed", { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (!brief) return;
    const fields = [...(baseEmbed.fields ?? [])];
    if (fields.length >= 24) return;
    fields.push({ name: "In short", value: clamp(brief, 1024), inline: false });
    const result = await this.options.sender.edit(channelId, messageId, { embeds: [{ ...baseEmbed, fields }] });
    if (!result.ok && !result.skipped) {
      this.options.logger.warn("alert narration edit failed", { messageId, error: result.error });
    }
  }

  /** Current picture for `/status`: live snapshot if we have one, else stored state. */
  overview(): StatusOverview {
    const now = this.nowMs();
    const states = this.options.repo.getAllStates();
    const source = this.lastSnapshot ? "kuma-status-page" : states.length > 0 ? "cached-state" : "none";
    const stale =
      this.lastPollMs === null || now - this.lastPollMs > 3 * 60_000 ? true : source === "cached-state";
    return {
      generatedMs: now,
      source,
      stale,
      monitors: states,
      fetchedMs: this.lastPollMs,
      error: this.lastError,
    };
  }

  /** Recent transitions for one monitor, for `/status history`. */
  history(monitorId: string, limit = 10) {
    return this.options.repo.getRecentEvents(monitorId, limit);
  }

  /** Monitors whose confirmed state reads as an outage. */
  downMonitors(): MonitorState[] {
    return this.overview().monitors.filter((m) => DOWN_LIKE.has(m.confirmedStatus));
  }

  /** Filter stored state by a loose name/URL substring. */
  find(query: string): MonitorState[] {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return [];
    return this.overview().monitors.filter(
      (m) =>
        m.displayName.toLowerCase().includes(needle) ||
        (m.url ?? "").toLowerCase().includes(needle) ||
        m.monitorId === needle,
    );
  }
}

interface AlertPayloadShape {
  monitorId: string;
  displayName: string;
  url: string | null;
  fromStatus: string;
  toStatus: string;
  confirmedAtMs: number;
  lastMessage: string | null;
  lastLatencyMs: number | null;
}

function parseAlertPayload(alert: AlertOutbox): AlertPayloadShape | null {
  try {
    const parsed = JSON.parse(alert.payloadJson) as Partial<AlertPayloadShape>;
    if (typeof parsed?.monitorId !== "string" || typeof parsed?.displayName !== "string") return null;
    return {
      monitorId: parsed.monitorId,
      displayName: parsed.displayName,
      url: typeof parsed.url === "string" ? parsed.url : null,
      fromStatus: String(parsed.fromStatus ?? "unknown"),
      toStatus: String(parsed.toStatus ?? "unknown"),
      confirmedAtMs: Number(parsed.confirmedAtMs ?? Date.now()),
      lastMessage: typeof parsed.lastMessage === "string" ? parsed.lastMessage : null,
      lastLatencyMs: typeof parsed.lastLatencyMs === "number" ? parsed.lastLatencyMs : null,
    };
  } catch {
    return null;
  }
}

function alertEmbed(
  payload: AlertPayloadShape,
  options: Pick<StatusFeatureOptions, "outageRoleId">,
): import("../discord/publisher.ts").OutgoingEmbed {
  const down = payload.toStatus === "down";
  const recovery = UP_LIKE.has(payload.toStatus) && DOWN_LIKE.has(payload.fromStatus);
  const title = down
    ? `${statusEmoji("down")} OUTAGE — ${clamp(sanitizeMentionText(payload.displayName), 200)}`
    : recovery
      ? `${statusEmoji("up")} RECOVERED — ${clamp(sanitizeMentionText(payload.displayName), 200)}`
      : `${statusEmoji(payload.toStatus)} ${clamp(sanitizeMentionText(payload.displayName), 200)} → ${payload.toStatus}`;

  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    { name: "Previous", value: `\`${payload.fromStatus}\``, inline: true },
    { name: "Now", value: `\`${payload.toStatus}\``, inline: true },
  ];
  if (payload.url) fields.push({ name: "Target", value: `\`${clamp(payload.url, 900)}\``, inline: false });

  void options;
  return {
    title: clamp(title, 250),
    description: down ? OUTAGE_LINE : recovery ? RECOVERY_LINE : undefined,
    color: down ? EMBED_COLORS.red : recovery ? EMBED_COLORS.green : EMBED_COLORS.grey,
    fields,
    footerText: "Source: Uptime Kuma · status only, not a diagnosis",
    timestampMs: payload.confirmedAtMs,
  };
}

/**
 * Map a raw Kuma code onto the confirmed-state vocabulary.
 *
 * This previously compared `String(snapshot.status)` — the digits "0"/"1" —
 * against the words "up"/"down", so it never matched and every baseline was
 * seeded as "unknown". Route through `normalizeStatus()` instead: it is the one
 * place the 0/1/2/3 codes are translated.
 */
function normalizeConfirmed(snapshot: MonitorSnapshot): MonitorState["confirmedStatus"] {
  const normalised = normalizeStatus(snapshot.status);
  if (normalised === "up") return "up";
  if (normalised === "down") return "down";
  if (normalised === "maintenance") return "maintenance";
  return "unknown";
}

function isConfigError(error: unknown): boolean {
  return typeof (error as { name?: string })?.name === "string" && (error as { name: string }).name === "KumaConfigError";
}

function describeKumaError(error: unknown): string {
  if (isConfigError(error)) {
    const steps = (error as KumaConfigError).setupSteps;
    return `${error instanceof Error ? error.message : String(error)}${steps?.length ? ` (needs a published status page; see README §Uptime Kuma)` : ""}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Human summary of the poll health, used by `/status` and the doctor. */
export function describeHealth(feature: StatusFeature, nowMs: number, timezone: string): string {
  const health = feature.health;
  if (!feature.configured) return "Feature A dormant: no Uptime Kuma status page configured.";
  if (health.lastError) return `Last poll failed (${health.lastError}). Showing last known state.`;
  if (health.lastPollMs === null) return "No poll has run yet.";
  return `Last poll ${timeAgo(nowMs, health.lastPollMs)} · ${health.monitors} monitors · tz ${timezone}`;
}
