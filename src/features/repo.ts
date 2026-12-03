/**
 * Feature C — GitHub Repo of the Week.
 *
 * Collects the trending week, ranks it deterministically (see repo-ranking.ts),
 * and publishes one winner plus runners-up. Advisory and boring-on-purpose: if
 * GitHub changes its markup, this reports the parse failure instead of inventing
 * a winner.
 *
 * Idempotency comes from the `publication` ledger keyed by ISO week
 * (`2026-W44`), so a restart on publish day never double-posts, and a late start
 * within the catch-up window posts exactly once.
 */

import type { Logger } from "../utils/logger.ts";
import type { GithubTrendingClient, TrendingRepo } from "../services/github-trending.ts";
import { TrendingParseError } from "../services/github-trending.ts";
import { rankRepos, selectWeekly } from "../services/repo-ranking.ts";
import type { RankedRepo } from "../services/repo-ranking.ts";
import type { RepoRepo, PublicationRepo, KvRepo } from "../database/repos.ts";
import type { ChannelSender, OutgoingEmbed } from "../discord/publisher.ts";
import { EMBED_COLORS } from "../discord/publisher.ts";
import { REPO_LINE } from "../data/persona.ts";
import { clamp, compactNumber, escapeDiscord, sanitizeMentionText } from "../utils/format.ts";
import { isoWeekKey, MS_PER_WEEK } from "../utils/time.ts";
import type { RepoBlurbInput } from "../services/llm-prompts.ts";

export interface RepoFeatureOptions {
  trending: GithubTrendingClient;
  repoRepo: RepoRepo;
  publicationRepo: PublicationRepo;
  kv: KvRepo;
  sender: ChannelSender;
  channelId: string | null;
  /** Runtime override (`/settings channel repo #x`), resolved at publish time. */
  resolveChannel?: (() => string | null) | undefined;
  /** Optional advisory blurb; null disables it. Never blocks the post. */
  narrate?: ((input: RepoBlurbInput) => Promise<string | null>) | undefined;
  /** Best-effort README fetch for the blurb; failure degrades to description-only. */
  fetchReadme?: ((fullName: string) => Promise<string | null>) | undefined;
  logger: Logger;
  candidateCount: number;
  /** Anti-repeat window: a repo featured in the last N weeks is excluded. */
  repeatCooldownWeeks?: number | undefined;
  nowMs?: () => number;
}

export interface WeeklyResult {
  published: boolean;
  weekKey: string;
  winner: string | null;
  candidates: number;
  skippedReason: string | null;
  error: string | null;
}

const DEFAULT_REPEAT_COOLDOWN_WEEKS = 12;

export class RepoFeature {
  private readonly options: RepoFeatureOptions;
  private readonly log: Logger;
  private readonly nowMs: () => number;
  /** Last successful shortlist, so `/repo weekly` can answer without a fetch. */
  private lastShortlist: RankedRepo[] = [];
  private lastCollectedMs: number | null = null;

  constructor(options: RepoFeatureOptions) {
    this.options = options;
    this.log = options.logger.child({ component: "repo" });
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /**
   * Collect + rank. Never throws: a parse failure is reported as a result so the
   * scheduler loop survives it.
   */
  async collect(): Promise<{ ok: boolean; shortlist: RankedRepo[]; error: string | null }> {
    const { trending, repoRepo, kv, candidateCount } = this.options;
    const now = this.nowMs();
    try {
      const parsed = await trending.fetch("weekly");
      const repos = parsed.repos.slice(0, Math.max(candidateCount, 3));
      const cooldownMs = (this.options.repeatCooldownWeeks ?? DEFAULT_REPEAT_COOLDOWN_WEEKS) * MS_PER_WEEK;
      const recentlyFeatured = repoRepo.recentlyFeatured(now, cooldownMs);
      const suggestions = repoRepo.approvedSuggestionMap();
      const shortlist = rankRepos(repos, { recentlyFeatured, suggestions, nowMs: now, repeatCooldownMs: cooldownMs });

      // Persist the full ranked set for the week: anti-repeat reads this later,
      // and it doubles as the audit trail for why a repo won.
      const weekKey = isoWeekKey(now);
      for (const ranked of shortlist) {
        repoRepo.recordSelection(weekKey, ranked.repo, ranked.score, ranked.rank, ranked.source, false);
      }
      this.lastShortlist = shortlist;
      this.lastCollectedMs = now;
      kv.set("repo.lastCollectMs", String(now));
      kv.set("repo.lastCollect.count", String(repos.length));
      kv.set("repo.lastCollect.rows", String(parsed.rowCount));
      this.log.info("trending collected", {
        rowCount: parsed.rowCount,
        parsed: repos.length,
        shortlist: shortlist.length,
        weekKey,
      });
      return { ok: true, shortlist, error: null };
    } catch (error) {
      const message =
        error instanceof TrendingParseError
          ? `GitHub trending parse failed (${error.rowCount} rows seen): ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error);
      this.log.warn("trending collection failed", { error: message });
      return { ok: false, shortlist: this.lastShortlist, error: message };
    }
  }

  /**
   * Publish this week's pick. Claims the week bucket first, so a crash or a
   * restart mid-publish cannot produce two posts for one week.
   */
  async publishWeekly(): Promise<WeeklyResult> {
    const { publicationRepo, sender, kv, logger } = this.options;
    const channelId = this.options.resolveChannel?.() ?? this.options.channelId;
    const now = this.nowMs();
    const weekKey = isoWeekKey(now);
    const bucket = `weekly-${weekKey}`;

    if (!channelId) {
      return {
        published: false,
        weekKey,
        winner: null,
        candidates: 0,
        skippedReason: "no repo channel is configured (INFY_REPO_CHANNEL_ID or /settings).",
        error: null,
      };
    }

    const claim = publicationRepo.claim("repo-weekly", bucket, channelId, { weekKey });
    if (claim === null) {
      logger.info("weekly bucket already claimed", { bucket });
      return {
        published: false,
        weekKey,
        winner: null,
        candidates: 0,
        skippedReason: "already-published-this-week",
        error: null,
      };
    }

    const collected = await this.collect();
    if (!collected.ok || collected.shortlist.length === 0) {
      const reason = collected.error ?? "no candidates after ranking";
      publicationRepo.markSkipped(claim, reason);
      return {
        published: false,
        weekKey,
        winner: null,
        candidates: collected.shortlist.length,
        skippedReason: reason,
        error: collected.error,
      };
    }

    const { winner, runnersUp } = selectWeekly(collected.shortlist, 2);
    if (!winner) {
      publicationRepo.markSkipped(claim, "empty shortlist");
      return {
        published: false,
        weekKey,
        winner: null,
        candidates: 0,
        skippedReason: "empty-shortlist",
        error: null,
      };
    }

    try {
      const embed = weeklyEmbed(winner, runnersUp, weekKey);
      const result = await sender.send(channelId, { embeds: [embed] });
      if (!result.ok && result.error) {
        publicationRepo.markFailed(claim, result.error);
        return {
          published: false,
          weekKey,
          winner: winner.repo.fullName,
          candidates: collected.shortlist.length,
          skippedReason: null,
          error: result.error,
        };
      }
      if (result.skipped) {
        // Test mode / buffered: record the selection, do not claim a Discord post.
        publicationRepo.markSkipped(claim, result.skipped);
        this.recordFeatured(collected.shortlist, false);
        kv.set("repo.lastWeeklyBucket", bucket);
        return {
          published: false,
          weekKey,
          winner: winner.repo.fullName,
          candidates: collected.shortlist.length,
          skippedReason: result.skipped,
          error: null,
        };
      }
      publicationRepo.markPublished(claim, result.messageId);
      this.recordFeatured(collected.shortlist, true);
      kv.set("repo.lastWeeklyBucket", bucket);
      kv.set("repo.lastWeeklyWinner", winner.repo.fullName);
      logger.info("repo of the week published", { weekKey, winner: winner.repo.fullName, messageId: result.messageId });
      if (result.messageId) void this.appendBlurb(channelId, result.messageId, embed, winner);
      return {
        published: true,
        weekKey,
        winner: winner.repo.fullName,
        candidates: collected.shortlist.length,
        skippedReason: null,
        error: null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      publicationRepo.markFailed(claim, message);
      return {
        published: false,
        weekKey,
        winner: winner.repo.fullName,
        candidates: collected.shortlist.length,
        skippedReason: null,
        error: message,
      };
    }
  }

  /**
   * Generate an optional "why read this" blurb and append it to the already
   * delivered embed. The weekly post never waits on, or fails with, the model.
   */
  private async appendBlurb(channelId: string, messageId: string, embed: OutgoingEmbed, winner: RankedRepo): Promise<void> {
    const narrate = this.options.narrate;
    if (!narrate) return;
    let readme = "";
    if (this.options.fetchReadme) {
      try {
        readme = (await this.options.fetchReadme(winner.repo.fullName)) ?? "";
      } catch {
        readme = "";
      }
    }
    let blurb: string | null = null;
    try {
      blurb = await narrate({
        fullName: winner.repo.fullName,
        description: winner.repo.description,
        language: winner.repo.language,
        starsThisWeek: winner.repo.starsThisPeriod,
        readme,
      });
    } catch (error) {
      this.log.warn("repo blurb failed", { error: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (!blurb) return;
    const fields = [...(embed.fields ?? [])];
    if (fields.length >= 24) return;
    fields.push({ name: "In short", value: clamp(blurb, 1024), inline: false });
    const result = await this.options.sender.edit(channelId, messageId, { embeds: [{ ...embed, fields }] });
    if (!result.ok && !result.skipped) this.log.warn("repo blurb edit failed", { messageId, error: result.error });
  }

  /** Mark the winner + runners-up as featured so anti-repeat sees them. */
  private recordFeatured(shortlist: readonly RankedRepo[], published: boolean): void {
    const { repoRepo } = this.options;
    const now = this.nowMs();
    const weekKey = isoWeekKey(now);
    for (const ranked of shortlist.slice(0, 3)) {
      repoRepo.recordSelection(weekKey, ranked.repo, ranked.score, ranked.rank, ranked.source, published);
    }
  }

  /** Current pick for `/repo weekly` — from the cached shortlist, else collects. */
  async current(): Promise<{ winner: RankedRepo | null; runnersUp: RankedRepo[]; weekKey: string; stale: boolean; error: string | null }> {
    const now = this.nowMs();
    const weekKey = isoWeekKey(now);
    let shortlist = this.lastShortlist;
    let stale = false;
    let error: string | null = null;
    // Cache for 6 hours: trending is a weekly signal, and re-fetching on every
    // command would burn the GitHub rate budget for no user-visible gain.
    if (this.lastCollectedMs === null || now - this.lastCollectedMs > 6 * 3_600_000) {
      const collected = await this.collect();
      if (collected.ok) shortlist = collected.shortlist;
      else {
        stale = true;
        error = collected.error;
      }
    }
    const { winner, runnersUp } = selectWeekly(shortlist, 2);
    return { winner, runnersUp, weekKey, stale, error };
  }

  /** Validate + store a community suggestion. Returns a user-facing outcome. */
  suggest(url: string, userId: string, note: string | null): { ok: boolean; fullName: string; message: string } {
    const { repoRepo } = this.options;
    const parsed = parseGithubUrl(url);
    if (!parsed) {
      return { ok: false, fullName: "", message: "That does not look like a GitHub repository URL. Expected `https://github.com/owner/repo`." };
    }
    const sanitizedNote = note ? clamp(sanitizeMentionText(note.trim()), 480) : null;
    const result = repoRepo.addSuggestion(parsed.fullName, parsed.url, userId, sanitizedNote);
    if (result.existed) {
      return { ok: true, fullName: parsed.fullName, message: `Already suggested — \`${parsed.fullName}\` is in the queue (id ${String(result.id)}).` };
    }
    return { ok: true, fullName: parsed.fullName, message: `Suggested \`${parsed.fullName}\` (id ${String(result.id)}). It joins the review queue and gets a bounded ranking boost once approved.` };
  }

  pendingSuggestions(limit = 10) {
    return this.options.repoRepo.pendingSuggestions(limit);
  }

  setSuggestionStatus(id: number, status: "approved" | "rejected" | "featured", reviewedBy: string): boolean {
    return this.options.repoRepo.setSuggestionStatus(id, status, reviewedBy);
  }
}

export function parseGithubUrl(input: string): { fullName: string; url: string } | null {
  const trimmed = input.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  const m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/i.exec(trimmed);
  if (!m) return null;
  const owner = m[1] ?? "";
  const name = m[2] ?? "";
  if (owner.length === 0 || name.length === 0) return null;
  if (name === "repo" || owner === "settings") return null;
  return { fullName: `${owner}/${name}`, url: `https://github.com/${owner}/${name}` };
}

export function weeklyEmbed(winner: RankedRepo, runnersUp: readonly RankedRepo[], weekKey: string): OutgoingEmbed {
  const repo = winner.repo;
  const fields: Array<{ name: string; value: string; inline: boolean }> = [];
  if (repo.description.trim().length > 0) {
    fields.push({ name: "What it is", value: clamp(escapeDiscord(repo.description), 1000), inline: false });
  }
  const stats = [
    repo.language ? `**Language:** ${repo.language}` : null,
    repo.stars !== null ? `**Stars:** ${compactNumber(repo.stars)}` : null,
    repo.starsThisPeriod !== null ? `**This week:** +${compactNumber(repo.starsThisPeriod)}` : null,
    repo.forks !== null ? `**Forks:** ${compactNumber(repo.forks)}` : null,
  ].filter((v): v is string => v !== null);
  if (stats.length > 0) fields.push({ name: "Numbers", value: stats.join(" · "), inline: false });
  if (winner.reasons.length > 0) {
    fields.push({ name: "Why this one", value: clamp(winner.reasons.map((r) => `• ${r}`).join("\n"), 1000), inline: false });
  }
  if (runnersUp.length > 0) {
    const lines = runnersUp.map((r) => `**${r.repo.fullName}** — ${compactNumber(r.repo.stars ?? 0)}★ · ${r.repo.language ?? "n/a"}`);
    fields.push({ name: "Runners-up", value: clamp(lines.join("\n"), 1000), inline: false });
  }
  return {
    title: `📦 Repo of the Week — ${clamp(sanitizeMentionText(repo.fullName), 200)}`,
    description: REPO_LINE,
    url: repo.url,
    color: EMBED_COLORS.blurple,
    fields,
    footerText: `Week ${weekKey} · ranked from GitHub trending · suggestion boosts are bounded, never an override`,
  };
}

/** Label a trending row for logs/commands without dumping the whole record. */
export function describeRepo(repo: TrendingRepo): string {
  return `${repo.fullName} (${repo.language ?? "n/a"}, ${repo.stars ?? "?"}★)`;
}
