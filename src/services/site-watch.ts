/**
 * Feature E — ITK live watch.
 *
 * Actively probes an explicit, admin-controlled allowlist of ITK hostnames and
 * keeps one edited status board plus transition announcements in the
 * announcement channel.
 *
 * Deliberate boundaries:
 *  - Only hosts inside `INFY_ITK_WATCH_ALLOW_SUFFIXES` are probed. No IPs, no
 *    ports, no paths, no wildcards. Otherwise this bot is an SSRF proxy.
 *  - GET `/` only. No crawling, no fuzzing, no auth. Five-minute default cadence.
 *  - Certificate-transparency candidates are still review-only; an admin must
 *    approve one before it is probed. `itk-discovery.ts`'s contract is intact.
 *  - Confirmation is the same anti-flap shape as Feature A: N consecutive
 *    observations, with the next poll pulled forward while a transition is
 *    pending.
 *
 * Degradation: an unreachable probe marks the host down; a failing Discord send
 * leaves the announcement queued. The loop never throws.
 */

import type { HttpClient } from "../utils/http.ts";
import { FetchError } from "../utils/http.ts";
import type { Logger } from "../utils/logger.ts";
import type { KvRepo } from "../database/repos.ts";
import type { SiteWatchRepo, SiteWatchRow, WatchStatus } from "../database/site-watch-repo.ts";
import type { ChannelSender, OutgoingEmbed } from "../discord/publisher.ts";
import { EMBED_COLORS } from "../discord/publisher.ts";
import { isAllowedWatchHost } from "../config.ts";
import { statusEmoji, clamp, sanitizeMentionText } from "../utils/format.ts";
import { timeAgo, MS_PER_MINUTE } from "../utils/time.ts";
import { OUTAGE_LINE, RECOVERY_LINE } from "../data/persona.ts";

export interface SiteWatchOptions {
  http: HttpClient;
  repo: SiteWatchRepo;
  kv: KvRepo;
  logger: Logger;
  sender: ChannelSender;
  /** Resolve the `itk` channel target. Called at send time, never cached. */
  resolveChannel: () => string | null;
  hosts: readonly string[];
  allowSuffixes: readonly string[];
  intervalMs: number;
  timeoutMs: number;
  /** A 2xx slower than this reads as `degraded` rather than `up`. */
  slowMs: number;
  confirmCount: number;
  confirmWindowMs: number;
  boardEnabled: boolean;
  announceRecovery: boolean;
  announceEveryone: boolean;
  outageRoleId: string | null;
  suppressKumaDups: boolean;
  /** Hostnames already covered by Uptime Kuma, for duplicate suppression. */
  kumaHostIndex?: (() => ReadonlySet<string>) | undefined;
  nowMs?: (() => number) | undefined;
}

export interface SiteWatchPollResult {
  ok: boolean;
  hosts: number;
  transitions: number;
  announced: number;
  failed: number;
  channelId: string | null;
  error: string | null;
  nextPollInMs: number | null;
}

export interface SiteWatchOverview {
  rows: SiteWatchRow[];
  lastPollMs: number | null;
  lastError: string | null;
  channelId: string | null;
  stale: boolean;
}

interface ProbeResult {
  status: Exclude<WatchStatus, "unknown">;
  statusCode: number | null;
  latencyMs: number;
  error: string | null;
}

const BOARD_CHANNEL_KEY = "sitewatch.board.channel";
const BOARD_MESSAGE_KEY = "sitewatch.board.message";
const BOARD_WARN_INTERVAL_MS = 10 * MS_PER_MINUTE;

export class SiteWatchFeature {
  private readonly options: SiteWatchOptions;
  private readonly log: Logger;
  private readonly nowMs: () => number;
  private readonly configHosts: Set<string>;
  private lastPollMs: number | null = null;
  private lastError: string | null = null;
  private polling = false;
  private lastChannelWarnMs = 0;
  private nextDelayMs: number | null = null;

  constructor(options: SiteWatchOptions) {
    this.options = options;
    this.log = options.logger.child({ component: "site-watch" });
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.configHosts = new Set(options.hosts.map((h) => h.trim().toLowerCase()).filter((h) => h.length > 0));
    // Make the configured hosts visible to `/itk-watch show` before the first
    // probe cycle finishes. This only inserts rows; it never changes a status.
    this.syncHosts();
  }

  /** Add configured hosts to the table. Never re-enables a disabled row. */
  syncHosts(): void {
    for (const host of this.configHosts) {
      this.options.repo.ensureHost(host, `https://${host}/`, "seed");
    }
  }

  /**
   * One probe cycle. Never throws: an unreachable host is a recorded `down`, a
   * failing Discord send leaves the announcement queued for the next drain.
   */
  async pollOnce(reason: string): Promise<SiteWatchPollResult> {
    if (this.polling) {
      return {
        ok: false,
        hosts: 0,
        transitions: 0,
        announced: 0,
        failed: 0,
        channelId: null,
        error: "a poll is already in flight",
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

  private async runPoll(reason: string): Promise<SiteWatchPollResult> {
    const { repo, logger } = this.options;
    this.syncHosts();
    const now = this.nowMs();
    const rows = repo.list();

    if (rows.length === 0) {
      this.nextDelayMs = null;
      return {
        ok: true,
        hosts: 0,
        transitions: 0,
        announced: 0,
        failed: 0,
        channelId: this.options.resolveChannel(),
        error: null,
        nextPollInMs: null,
      };
    }

    let transitions = 0;
    let hasPending = false;
    let probeErrors = 0;

    for (const row of rows) {
      const probe = await this.probe(row.host);
      if (probe.status === "down") probeErrors += 1;
      const result = this.applyProbe(row, probe);
      if (result.transition) transitions += 1;
      if (result.pending) hasPending = true;
    }

    const delivered = await this.drainAnnouncements();
    if (this.options.boardEnabled) await this.refreshBoard();

    this.lastPollMs = now;
    this.lastError = probeErrors > 0 ? `${probeErrors}/${rows.length} hosts unreachable` : null;
    if (transitions > 0) {
      logger.info("itk watch transitions confirmed", { reason, count: transitions });
    }
    // While a transition is pending, pull the next probe forward so an outage is
    // confirmed in seconds, exactly like the Kuma tracker.
    this.nextDelayMs = hasPending ? this.options.confirmWindowMs : null;

    return {
      ok: true,
      hosts: rows.length,
      transitions,
      announced: delivered.sent,
      failed: delivered.failed,
      channelId: this.options.resolveChannel(),
      error: null,
      nextPollInMs: hasPending ? this.options.confirmWindowMs : null,
    };
  }

  /** Probe one host. `https://` only; the endpoint is public by definition. */
  async probe(host: string): Promise<ProbeResult> {
    const { http, timeoutMs } = this.options;
    const url = `https://${host}/`;
    const started = this.nowMs();
    try {
      const response = await http.get(url, {
        timeoutMs,
        maxBytes: 64 * 1024,
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        // Do not follow redirects: an allowlisted host must not be able to point
        // the probe at an arbitrary address. A redirect still proves liveness.
        redirect: "manual",
        // One attempt: two extra retries per host every five minutes is noise
        // for an upstream that is genuinely down.
        retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      });
      const latencyMs = this.nowMs() - started;
      const status: ProbeResult["status"] = latencyMs > this.options.slowMs ? "degraded" : "up";
      return { status, statusCode: response.status, latencyMs, error: null };
    } catch (error) {
      const latencyMs = this.nowMs() - started;
      if (error instanceof FetchError) {
        // 3xx is a live server that answered (we do not follow it); 4xx/429 is a
        // reachable but misconfigured service → degraded. 5xx, timeouts and
        // network errors are down.
        if (error.status !== undefined && error.status >= 300 && error.status < 400) {
          const status: ProbeResult["status"] = latencyMs > this.options.slowMs ? "degraded" : "up";
          return { status, statusCode: error.status, latencyMs, error: null };
        }
        if (error.kind === "http_4xx" || error.kind === "http_429") {
          return { status: "degraded", statusCode: error.status ?? null, latencyMs, error: error.kind };
        }
        return { status: "down", statusCode: error.status ?? null, latencyMs, error: error.kind };
      }
      return {
        status: "down",
        statusCode: null,
        latencyMs,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private applyProbe(row: SiteWatchRow, probe: ProbeResult): { transition: boolean; pending: boolean } {
    const now = this.nowMs();
    const next: SiteWatchRow = {
      ...row,
      lastStatusCode: probe.statusCode,
      lastLatencyMs: probe.latencyMs,
      lastError: probe.error,
      lastCheckedMs: now,
      updatedMs: now,
    };

    // First contact: adopt the observation silently. Announcing "down" minutes
    // after a restart, for an outage that predates the process, is noise.
    if (row.confirmedStatus === "unknown") {
      next.confirmedStatus = probe.status;
      next.pendingStatus = null;
      next.pendingCount = 0;
      next.pendingSinceMs = null;
      this.options.repo.saveState(next);
      return { transition: false, pending: false };
    }

    if (probe.status === row.confirmedStatus) {
      next.pendingStatus = null;
      next.pendingCount = 0;
      next.pendingSinceMs = null;
      this.options.repo.saveState(next);
      return { transition: false, pending: false };
    }

    // Same observation as the pending one extends the streak; a different one
    // starts a new streak at 1. `confirmCount <= 1` therefore confirms at once.
    const streak = row.pendingStatus === probe.status ? row.pendingCount + 1 : 1;
    if (streak >= this.options.confirmCount) {
      const from = row.confirmedStatus;
      const to = probe.status;
      next.confirmedStatus = to;
      next.lastChangeMs = now;
      next.pendingStatus = null;
      next.pendingCount = 0;
      next.pendingSinceMs = null;
      this.options.repo.saveState(next);
      this.options.repo.insertEvent({
        host: row.host,
        fromStatus: from,
        toStatus: to,
        reason: probe.error ?? `HTTP ${probe.statusCode ?? "?"} in ${probe.latencyMs}ms`,
        confirmedAtMs: now,
      });
      this.queueAnnouncement(row.host, from, to, now);
      return { transition: true, pending: false };
    }

    next.pendingStatus = probe.status;
    next.pendingCount = streak;
    next.pendingSinceMs = row.pendingStatus === probe.status ? (row.pendingSinceMs ?? now) : now;
    this.options.repo.saveState(next);
    return { transition: false, pending: true };
  }

  private queueAnnouncement(host: string, from: string, to: string, now: number): void {
    let kind: "down" | "recovery" | "degraded" | null = null;
    if (to === "down") kind = "down";
    else if (to === "up" && (from === "down" || from === "degraded")) kind = "recovery";
    if (!kind) return; // degraded transitions stay on the board only.
    if (kind === "recovery" && !this.options.announceRecovery) return;
    if (this.options.suppressKumaDups && this.options.kumaHostIndex?.().has(host)) {
      this.log.info("suppressing ITK announcement; host is already covered by Uptime Kuma", { host, kind });
      return;
    }

    const channelId = this.options.resolveChannel();
    if (!channelId) {
      // Still queue it: the transition is real, and an admin may configure the
      // channel before the next drain. Delivery uses the channel resolved at
      // drain time, not this placeholder.
      this.warnChannelMissing();
    }

    this.options.repo.enqueueAnnouncement({
      host,
      kind,
      channelId: channelId ?? "unset",
      dedupeKey: `${host}:${kind}:${now}`,
      createdMs: now,
    });
  }

  /** Deliver queued transition posts. At-least-once: failures stay pending. */
  async drainAnnouncements(): Promise<{ sent: number; failed: number }> {
    const out = { sent: 0, failed: 0 };
    const pending = this.options.repo.pendingAnnouncements(20);
    if (pending.length === 0) return out;

    const channelId = this.options.resolveChannel();
    if (!channelId) {
      this.warnChannelMissing();
      return out;
    }

    for (const announcement of pending) {
      const state = this.options.repo.get(announcement.host);
      if (!state) {
        this.options.repo.markAnnouncementSkipped(announcement.id, "host no longer watched");
        continue;
      }
      const embed = announcementEmbed(state, announcement.kind);
      const payload = {
        embeds: [embed],
        mentionRoleId:
          announcement.kind === "recovery" && !this.options.announceEveryone ? this.options.outageRoleId : null,
        mentionEveryone: announcement.kind === "recovery" && this.options.announceEveryone,
      };
      const result = await this.options.sender.send(channelId, payload);
      if (result.ok) {
        this.options.repo.markAnnouncementSent(announcement.id, result.messageId, this.nowMs());
        out.sent += 1;
        this.log.info("itk announcement delivered", {
          host: announcement.host,
          kind: announcement.kind,
          messageId: result.messageId,
        });
      } else if (result.skipped) {
        this.options.repo.markAnnouncementSkipped(announcement.id, result.skipped);
      } else {
        this.options.repo.requeueAnnouncement(announcement.id, result.error ?? "send failed", announcement.attempts + 1);
        out.failed += 1;
        this.log.warn("itk announcement failed; will retry", {
          host: announcement.host,
          error: result.error,
        });
      }
    }
    return out;
  }

  /** Keep one board message current. Edits in place; reposts if it was deleted. */
  async refreshBoard(): Promise<void> {
    const channelId = this.options.resolveChannel();
    if (!channelId) return;
    const rows = this.options.repo.list();
    if (rows.length === 0) return;

    const embed = boardEmbed(rows, this.nowMs(), this.options.intervalMs);
    const storedChannel = this.options.kv.get(BOARD_CHANNEL_KEY);
    const storedMessage = this.options.kv.get(BOARD_MESSAGE_KEY);

    if (storedChannel === channelId && storedMessage) {
      const edited = await this.options.sender.edit(channelId, storedMessage, { embeds: [embed] });
      if (edited.ok) return;
      if (edited.skipped) return; // test mode: do not churn buffers
      this.log.warn("board edit failed; reposting", { error: edited.error });
    }

    const sent = await this.options.sender.send(channelId, { embeds: [embed] });
    if (sent.ok && (sent.messageId || sent.skipped)) {
      // In test mode there is no real message id; storing a sentinel keeps the
      // buffer from growing by one board every cycle.
      this.options.kv.set(BOARD_CHANNEL_KEY, channelId);
      this.options.kv.set(BOARD_MESSAGE_KEY, sent.messageId ?? "buffered");
    }
  }

  /** Scheduler hook: shorter gap while a transition is awaiting confirmation. */
  nextDelayOverride(): number | null {
    return this.nextDelayMs;
  }

  overview(): SiteWatchOverview {
    const now = this.nowMs();
    const rows = this.options.repo.list();
    const stale =
      this.lastPollMs === null || now - this.lastPollMs > Math.max(3 * this.options.intervalMs, 15 * MS_PER_MINUTE);
    return {
      rows,
      lastPollMs: this.lastPollMs,
      lastError: this.lastError,
      channelId: this.options.resolveChannel(),
      stale,
    };
  }

  find(query: string): SiteWatchRow[] {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return [];
    return this.options.repo.list().filter((row) => row.host.includes(needle));
  }

  history(host: string, limit = 10) {
    return this.options.repo.recentEvents(host, limit);
  }

  /** Admin action: add a host. Validates the SSRF boundary before persisting. */
  addHost(raw: string, actorId: string): { ok: boolean; host: string; message: string } {
    const host = raw.trim().toLowerCase().replace(/\/+$/, "");
    if (!isAllowedWatchHost(host, this.options.allowSuffixes)) {
      return {
        ok: false,
        host,
        message: `\`${raw}\` is not inside the allowed suffixes (${this.options.allowSuffixes.join(", ")}). Use a bare hostname such as \`kuliah.itk.ac.id\`.`,
      };
    }
    this.options.repo.ensureHost(host, `https://${host}/`, "approved");
    this.options.repo.setEnabled(host, true);
    this.log.info("itk watch host added", { host, actorId });
    return { ok: true, host, message: `Now watching \`${host}\` (first check on the next cycle).` };
  }

  removeHost(raw: string, actorId: string): { ok: boolean; message: string } {
    const host = raw.trim().toLowerCase().replace(/\/+$/, "");
    const row = this.options.repo.get(host);
    if (!row) {
      return { ok: false, message: `\`${host}\` was not in the watch list.` };
    }
    // A seed host would be re-inserted by the next `syncHosts()`; disable it
    // instead, which `ensureHost` deliberately preserves across restarts. An
    // approved host has no such resurrection path, so remove it outright.
    const removed = row.source === "seed" ? this.options.repo.disable(host) : this.options.repo.remove(host);
    if (removed) this.log.info("itk watch host removed", { host, source: row.source, actorId });
    return {
      ok: removed,
      message: removed
        ? row.source === "seed"
          ? `Stopped watching \`${host}\` (it is a configured seed; re-add it with \`/itk-watch add\`).`
          : `Stopped watching \`${host}\`.`
        : `\`${host}\` could not be removed.`,
    };
  }

  private warnChannelMissing(): void {
    const now = this.nowMs();
    if (now - this.lastChannelWarnMs < BOARD_WARN_INTERVAL_MS) return;
    this.lastChannelWarnMs = now;
    this.log.warn("ITK announcement channel is unset; transitions stay queued", {
      hint: "set INFY_ANNOUNCEMENT_CHANNEL_ID or run /settings channel itk #channel",
    });
  }
}

export function boardEmbed(rows: readonly SiteWatchRow[], nowMs: number, intervalMs: number): OutgoingEmbed {
  const down = rows.filter((r) => r.confirmedStatus === "down").length;
  const degraded = rows.filter((r) => r.confirmedStatus === "degraded").length;
  const lines = rows.map((row) => {
    const pending =
      row.pendingStatus && row.pendingStatus !== row.confirmedStatus ? ` _(confirming ${row.pendingStatus})_` : "";
    const latency = row.lastLatencyMs !== null ? ` · ${row.lastLatencyMs}ms` : "";
    const checked = row.lastCheckedMs !== null ? ` · ${timeAgo(nowMs, row.lastCheckedMs)}` : "";
    return `${statusEmoji(row.confirmedStatus)} **${sanitizeMentionText(row.host)}** — \`${row.confirmedStatus}\`${latency}${checked}${pending}`;
  });

  const color = down > 0 ? EMBED_COLORS.red : degraded > 0 ? EMBED_COLORS.yellow : EMBED_COLORS.green;
  const summary =
    down > 0
      ? `${down} unreachable · ${rows.length - down} reachable`
      : degraded > 0
        ? `${degraded} degraded · ${rows.length - degraded} healthy`
        : `All ${rows.length} hosts responding`;

  return {
    title: "🏛️ ITK Live Status",
    description: clamp(lines.join("\n"), 3_500),
    color,
    fields: [{ name: "Summary", value: summary, inline: false }],
    footerText: `Probed every ${Math.round(intervalMs / MS_PER_MINUTE)}m · unofficial community check, not an ITK status page`,
    timestampMs: nowMs,
  };
}

export function announcementEmbed(row: SiteWatchRow, kind: "down" | "recovery" | "degraded"): OutgoingEmbed {
  const down = kind === "down";
  const title = down
    ? `${statusEmoji("down")} ITK service DOWN — ${sanitizeMentionText(row.host)}`
    : kind === "recovery"
      ? `${statusEmoji("up")} ITK service RECOVERED — ${sanitizeMentionText(row.host)}`
      : `${statusEmoji("degraded")} ITK service DEGRADED — ${sanitizeMentionText(row.host)}`;

  const fields: Array<{ name: string; value: string; inline: boolean }> = [
    { name: "Host", value: `\`${row.url}\``, inline: false },
    { name: "Now", value: `\`${row.confirmedStatus}\``, inline: true },
  ];
  if (row.lastStatusCode !== null) fields.push({ name: "HTTP", value: `\`${row.lastStatusCode}\``, inline: true });
  if (row.lastLatencyMs !== null) fields.push({ name: "Latency", value: `\`${row.lastLatencyMs}ms\``, inline: true });
  if (row.lastError) fields.push({ name: "Last error", value: `\`${clamp(row.lastError, 300)}\``, inline: false });

  return {
    title: clamp(title, 250),
    description: down ? OUTAGE_LINE : kind === "recovery" ? RECOVERY_LINE : undefined,
    color: down ? EMBED_COLORS.red : kind === "recovery" ? EMBED_COLORS.green : EMBED_COLORS.yellow,
    fields,
    footerText: "Live HTTP probe · unofficial, not an ITK status page",
    timestampMs: row.lastChangeMs ?? row.lastCheckedMs ?? undefined,
  };
}
