/**
 * Repo-of-the-week ranking.
 *
 * Pure, deterministic, unit tested. Takes trending rows plus context (history,
 * suggestions, config) and produces an ordered shortlist.
 *
 * Why not "post whatever GitHub trends first": trending is dominated by
 * news-cycle repos and by mega-accounts, and it repeats itself week to week. The
 * community value is in *durable, learnable* projects. So:
 *
 *   momentum        stars-this-period relative to total stars (new interest, not bulk)
 *   discoverability description present, language set, not archived
 *   diversity       cap per owner and per language so one launch doesn't sweep the week
 *   anti-repeat     repos featured recently are excluded outright
 *   suggestions     community picks get a bounded boost, never an override
 *
 * Every weight is a named constant so a test can assert the exact score.
 */

import type { TrendingRepo } from "./github-trending.ts";

export interface RepoContext {
  /** full_name -> ms of last feature, used for anti-repeat. */
  recentlyFeatured: ReadonlyMap<string, number>;
  /** Approved community suggestions by full_name. */
  suggestions?: ReadonlyMap<string, { note: string | null; stars: number | null }> | undefined;
  nowMs: number;
  /** Exclude anything featured within this window. */
  repeatCooldownMs?: number | undefined;
  maxPerOwner?: number | undefined;
  maxPerLanguage?: number | undefined;
}

export interface RankedRepo {
  repo: TrendingRepo;
  score: number;
  reasons: string[];
  rank: number;
  source: "trending" | "suggestion";
}

const MOMENTUM_MAX = 45;
const DESCRIPTION_POINTS = 10;
const LANGUAGE_POINTS = 6;
const ESTABLISHED_MIN_STARS = 200;
const ESTABLISHED_POINTS = 8;
const WELL_KNOWN_STARS = 50_000;
const BULK_PENALTY = 12;
const SUGGESTION_BOOST = 15;
const ARCHIFIED_PENALTY = 1000;
const DEFAULT_REPEAT_COOLDOWN_MS = 12 * 86_400_000;
const DEFAULT_MAX_PER_OWNER = 1;
const DEFAULT_MAX_PER_LANGUAGE = 3;

export function momentumRatio(repo: TrendingRepo): number {
  const period = repo.starsThisPeriod ?? 0;
  const total = repo.stars ?? 0;
  if (period <= 0) return 0;
  if (total <= 0) return 1;
  // Ratio of this period's growth to the existing base, saturating at 1.
  // A 500-star repo gaining 400 this week outranks a 60k-star repo gaining 400.
  return Math.min(1, period / Math.max(total - period, 1));
}

export function scoreRepo(repo: TrendingRepo, context: RepoContext): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = 0;

  const ratio = momentumRatio(repo);
  const momentum = Math.round(ratio * MOMENTUM_MAX);
  if (momentum > 0) {
    score += momentum;
    reasons.push(`momentum +${momentum} (${repo.starsThisPeriod ?? 0} new stars this period)`);
  }

  if (repo.description.trim().length >= 12) {
    score += DESCRIPTION_POINTS;
    reasons.push(`documented +${DESCRIPTION_POINTS}`);
  }
  if (repo.language) {
    score += LANGUAGE_POINTS;
    reasons.push(`language ${repo.language} +${LANGUAGE_POINTS}`);
  }
  const stars = repo.stars ?? 0;
  if (stars >= ESTABLISHED_MIN_STARS) {
    score += ESTABLISHED_POINTS;
    reasons.push(`established +${ESTABLISHED_POINTS}`);
  }
  if (stars > WELL_KNOWN_STARS) {
    score -= BULK_PENALTY;
    reasons.push(`already famous -${BULK_PENALTY}`);
  }
  if (repo.archived) {
    score -= ARCHIFIED_PENALTY;
    reasons.push("archived: excluded");
  }

  const suggestion = context.suggestions?.get(repo.fullName);
  if (suggestion) {
    score += SUGGESTION_BOOST;
    reasons.push(`community suggestion +${SUGGESTION_BOOST}`);
  }

  return { score: Math.max(score, 0), reasons };
}

/** Rank trending rows into a shortlist, applying diversity and anti-repeat caps. */
export function rankRepos(repos: readonly TrendingRepo[], context: RepoContext): RankedRepo[] {
  const cooldown = context.repeatCooldownMs ?? DEFAULT_REPEAT_COOLDOWN_MS;
  const maxPerOwner = context.maxPerOwner ?? DEFAULT_MAX_PER_OWNER;
  const maxPerLanguage = context.maxPerLanguage ?? DEFAULT_MAX_PER_LANGUAGE;

  const candidates: Array<{ repo: TrendingRepo; score: number; reasons: string[]; source: "trending" | "suggestion" }> = [];

  for (const repo of repos) {
    const last = context.recentlyFeatured.get(repo.fullName);
    if (last !== undefined && context.nowMs - last < cooldown) continue;
    const { score, reasons } = scoreRepo(repo, context);
    candidates.push({ repo, score, reasons, source: "trending" });
  }

  // Suggestions that are not in the trending set still get considered, at their
  // own score. They never jump the queue: the boost is bounded.
  for (const [fullName, suggestion] of context.suggestions ?? []) {
    if (candidates.some((c) => c.repo.fullName === fullName)) continue;
    const synthetic: TrendingRepo = {
      owner: fullName.split("/")[0] ?? "",
      name: fullName.split("/")[1] ?? "",
      fullName,
      url: `https://github.com/${fullName}`,
      description: suggestion.note ?? "",
      language: null,
      stars: suggestion.stars ?? null,
      forks: null,
      starsThisPeriod: null,
      builtBy: [],
    };
    const { score, reasons } = scoreRepo(synthetic, context);
    candidates.push({ repo: synthetic, score, reasons, source: "suggestion" });
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.repo.fullName.localeCompare(b.repo.fullName);
  });

  const byOwner = new Map<string, number>();
  const byLanguage = new Map<string, number>();
  const out: RankedRepo[] = [];

  for (const candidate of candidates) {
    const ownerCount = byOwner.get(candidate.repo.owner) ?? 0;
    if (ownerCount >= maxPerOwner) continue;
    const language = candidate.repo.language ?? "<none>";
    const languageCount = byLanguage.get(language) ?? 0;
    if (language !== "<none>" && languageCount >= maxPerLanguage) continue;
    byOwner.set(candidate.repo.owner, ownerCount + 1);
    byLanguage.set(language, languageCount + 1);
    out.push({ ...candidate, rank: out.length + 1 });
  }

  return out;
}

/** Pick the winner plus runners-up for the weekly embed. */
export function selectWeekly(shortlist: readonly RankedRepo[], runnerUpCount = 2): { winner: RankedRepo | null; runnersUp: RankedRepo[] } {
  const [winner, ...rest] = shortlist;
  if (!winner) return { winner: null, runnersUp: [] };
  return { winner, runnersUp: rest.slice(0, runnerUpCount) };
}
