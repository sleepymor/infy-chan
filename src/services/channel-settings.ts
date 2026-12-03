/**
 * Runtime channel routing.
 *
 * `.env` remains the deployment default, but a community bot changes its
 * announcement channel far more often than it restarts. Administrators can
 * therefore override any target from Discord with `/settings channel`; the
 * override lives in `kv_store` and wins until `/settings reset` clears it.
 *
 * Resolution order is always: runtime override -> environment default ->
 * documented fallback. A missing channel is reported, never guessed: the
 * announcement and ITK targets fall back to the alert channel only because that
 * is where those posts used to go, and dropping them silently would be worse.
 */

import type { KvRepo } from "../database/repos.ts";
import type { CoreConfig } from "../config.ts";

export type ChannelTarget = "announcement" | "alerts" | "security" | "repo" | "itk";

export const CHANNEL_TARGETS: readonly ChannelTarget[] = [
  "announcement",
  "alerts",
  "security",
  "repo",
  "itk",
];

export type ChannelSource = "runtime" | "env" | "fallback" | "unset";

export interface ResolvedChannel {
  target: ChannelTarget;
  channelId: string | null;
  source: ChannelSource;
  /** Env variable that owns this target, for error messages and `/settings show`. */
  envName: string;
}

const ENV_NAMES: Readonly<Record<ChannelTarget, string>> = {
  announcement: "INFY_ANNOUNCEMENT_CHANNEL_ID",
  alerts: "INFY_ALERT_CHANNEL_ID",
  security: "INFY_SECURITY_CHANNEL_ID",
  repo: "INFY_REPO_CHANNEL_ID",
  itk: "INFY_ANNOUNCEMENT_CHANNEL_ID (inherited)",
};

const KV_PREFIX = "channel.";

function envDefault(core: CoreConfig, target: ChannelTarget): string | undefined {
  switch (target) {
    case "announcement":
      return core.announcementChannelId;
    case "alerts":
      return core.alertChannelId;
    case "security":
      return core.securityChannelId;
    case "repo":
      return core.repoChannelId;
    case "itk":
      // The ITK board lives beside `/announce` and `/daily`. If the dedicated
      // announcement channel is unset, `describe` falls back to the alert
      // channel below (the pre-2026 location).
      return core.announcementChannelId;
    default:
      return undefined;
  }
}

export interface ChannelSettingsOptions {
  kv: KvRepo;
  core: CoreConfig;
  onLog?: ((message: string, fields: Record<string, unknown>) => void) | undefined;
}

export class ChannelSettings {
  private readonly kv: KvRepo;
  private readonly core: CoreConfig;
  private readonly log: ChannelSettingsOptions["onLog"];

  constructor(options: ChannelSettingsOptions) {
    this.kv = options.kv;
    this.core = options.core;
    this.log = options.onLog;
  }

  /** Effective channel id for a target, or null when nothing is configured. */
  resolve(target: ChannelTarget): string | null {
    return this.describe(target).channelId;
  }

  describe(target: ChannelTarget): ResolvedChannel {
    const runtime = this.kv.get(`${KV_PREFIX}${target}`) ?? null;
    if (runtime) {
      return { target, channelId: runtime, source: "runtime", envName: ENV_NAMES[target] };
    }

    const fromEnv = envDefault(this.core, target) ?? null;
    if (fromEnv) {
      return { target, channelId: fromEnv, source: "env", envName: ENV_NAMES[target] };
    }

    // Only the two announcement-ish targets inherit. Security and repo posts
    // must never silently land in the outage channel.
    if (target === "announcement" || target === "itk") {
      const alert = this.core.alertChannelId ?? null;
      if (alert) {
        return { target, channelId: alert, source: "fallback", envName: ENV_NAMES[target] };
      }
    }

    return { target, channelId: null, source: "unset", envName: ENV_NAMES[target] };
  }

  /** Persist a runtime override. Returns the resolved record. */
  set(target: ChannelTarget, channelId: string, actorId: string): ResolvedChannel {
    this.kv.set(`${KV_PREFIX}${target}`, channelId);
    const resolved = this.describe(target);
    this.log?.("channel override set", { target, channelId, actorId, source: resolved.source });
    return resolved;
  }

  /** Drop the override; the env default (or documented fallback) takes over. */
  reset(target: ChannelTarget, actorId: string): ResolvedChannel {
    this.kv.delete(`${KV_PREFIX}${target}`);
    const resolved = this.describe(target);
    this.log?.("channel override cleared", { target, actorId, channelId: resolved.channelId, source: resolved.source });
    return resolved;
  }

  /** All targets, for `/settings show`. */
  describeAll(): ResolvedChannel[] {
    return CHANNEL_TARGETS.map((target) => this.describe(target));
  }
}
