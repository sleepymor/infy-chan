/**
 * Security relevance scoring.
 *
 * Pure function over a CVE record + keyword config. Deterministic and fully unit
 * tested: the same input always produces the same score, so a digest never
 * reorders items between runs and a test can assert exact numbers.
 *
 * Scoring model (0–100, clamped):
 *   KEV listed                    +50  (actively exploited: the strongest signal)
 *   CVSS base score               +0..30 (scaled linearly 0..10 → 0..30)
 *   keyword hit in description    +8 each, capped at 24
 *   keyword hit in vendor/product +12 each, capped at 24
 *   ransomware campaign use       +10
 *   published within 7 days       +6   (freshness, decays by age)
 *
 * Keywords are matched case-insensitively on word boundaries where the keyword is
 * alphanumeric, and as substrings otherwise (so "node.js" and "c+" behave).
 * False-negative avoidance matters more here than precision: a missed KEV entry is
 * worse than a noisy digest, and the digest is advisory, not an ITK finding.
 */

import type { CveRecord } from "./nvd.ts";
import type { KevRecord } from "./cisa-kev.ts";

export interface ScoredCve {
  cve: CveRecord;
  score: number;
  matchedKeywords: string[];
  kev: boolean;
  kevDueMs: number | null;
  kevAction: string | null;
  ransomwareUse: string | null;
  breakdown: ScoreBreakdown;
}

export interface ScoreBreakdown {
  kev: number;
  cvss: number;
  descriptionHits: number;
  vendorProductHits: number;
  ransomware: number;
  freshness: number;
}

export interface ScorerOptions {
  keywords: readonly string[];
  minCvss: number;
  nowMs: number;
}

const KEYWORD_DESCRIPTION_WEIGHT = 8;
const KEYWORD_DESCRIPTION_CAP = 24;
const KEYWORD_SCOPE_WEIGHT = 12;
const KEYWORD_SCOPE_CAP = 24;
const KEV_WEIGHT = 50;
const RANSOMWARE_WEIGHT = 10;
const FRESHNESS_WEIGHT = 6;
const FRESHNESS_WINDOW_MS = 7 * 86_400_000;
const CVSS_MAX_CONTRIBUTION = 30;

/** Compile a keyword into a matcher that respects word boundaries where sensible. */
export function keywordMatcher(keyword: string): (haystack: string) => boolean {
  const needle = keyword.trim().toLowerCase();
  if (needle.length === 0) return () => false;
  const wordLike = /^[a-z0-9][a-z0-9 .+#/_-]*$/.test(needle);
  if (!wordLike) return (haystack: string) => haystack.includes(needle);
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^a-z0-9])(${escaped})([^a-z0-9]|$)`, "i");
  return (haystack: string) => re.test(haystack);
}

export class RelevanceScorer {
  private readonly keywords: readonly string[];
  private readonly matchers: Array<{ keyword: string; matches: (haystack: string) => boolean }>;
  private readonly minCvss: number;
  private readonly nowMs: number;

  constructor(options: ScorerOptions) {
    this.keywords = options.keywords.filter((k) => k.trim().length > 0);
    this.matchers = this.keywords.map((keyword) => ({ keyword, matches: keywordMatcher(keyword) }));
    this.minCvss = options.minCvss;
    this.nowMs = options.nowMs;
  }

  /** Score one CVE. Returns null when it is below the reporting floor. */
  score(cve: CveRecord, kev?: KevRecord | null): ScoredCve | null {
    const matched = new Set<string>();
    const description = cve.description.toLowerCase();
    let descriptionHits = 0;
    for (const matcher of this.matchers) {
      if (matcher.matches(description)) {
        descriptionHits += 1;
        matched.add(matcher.keyword);
      }
    }

    const scope = [...cve.vendors, ...cve.products].join(" ").toLowerCase();
    let scopeHits = 0;
    for (const matcher of this.matchers) {
      if (matcher.matches(scope)) {
        scopeHits += 1;
        matched.add(matcher.keyword);
      }
    }

    const score = cve.cvssScore;
    const kevListed = kev !== undefined && kev !== null;
    const effectiveScore = kevListed ? Math.max(score ?? 0, 9) : score;

    // Floor: unless it is actively exploited, low-severity noise is not reported.
    if (!kevListed && (effectiveScore === null || effectiveScore < this.minCvss)) {
      return null;
    }

    const breakdown: ScoreBreakdown = {
      kev: kevListed ? KEV_WEIGHT : 0,
      cvss: clamp(Math.round(((effectiveScore ?? 0) / 10) * CVSS_MAX_CONTRIBUTION), 0, CVSS_MAX_CONTRIBUTION),
      descriptionHits: Math.min(descriptionHits * KEYWORD_DESCRIPTION_WEIGHT, KEYWORD_DESCRIPTION_CAP),
      vendorProductHits: Math.min(scopeHits * KEYWORD_SCOPE_WEIGHT, KEYWORD_SCOPE_CAP),
      ransomware: kevListed && /known\b.*ransomware|^yes$/i.test(kev?.ransomwareUse ?? "") ? RANSOMWARE_WEIGHT : 0,
      freshness: freshnessPoints(cve.publishedMs, this.nowMs),
    };

    const total = clamp(
      breakdown.kev + breakdown.cvss + breakdown.descriptionHits + breakdown.vendorProductHits + breakdown.ransomware + breakdown.freshness,
      0,
      100,
    );

    return {
      cve,
      score: total,
      matchedKeywords: [...matched].sort(),
      kev: kevListed,
      kevDueMs: kev?.dueDate ?? null,
      kevAction: kev?.requiredAction ?? null,
      ransomwareUse: kev?.ransomwareUse ?? null,
      breakdown,
    };
  }

  /** Score a batch, highest first. Items below the floor are dropped. */
  scoreAll(cves: readonly CveRecord[], kevIndex: ReadonlyMap<string, KevRecord> = new Map()): ScoredCve[] {
    const out: ScoredCve[] = [];
    for (const cve of cves) {
      const scored = this.score(cve, kevIndex.get(cve.cveId) ?? null);
      if (scored) out.push(scored);
    }
    return sortScored(out);
  }
}

export function sortScored(items: readonly ScoredCve[]): ScoredCve[] {
  return [...items].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // Tie-break deterministically: KEV first, then newest, then CVE id.
    if (a.kev !== b.kev) return a.kev ? -1 : 1;
    const aTime = a.cve.publishedMs ?? 0;
    const bTime = b.cve.publishedMs ?? 0;
    if (bTime !== aTime) return bTime - aTime;
    return a.cve.cveId.localeCompare(b.cve.cveId);
  });
}

function freshnessPoints(publishedMs: number | null, nowMs: number): number {
  if (publishedMs === null) return 0;
  const age = nowMs - publishedMs;
  if (age < 0 || age >= FRESHNESS_WINDOW_MS) return 0;
  return Math.round(FRESHNESS_WEIGHT * (1 - age / FRESHNESS_WINDOW_MS));
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function severityLabel(score: number): "critical" | "high" | "medium" | "low" {
  if (score >= 90) return "critical";
  if (score >= 70) return "high";
  if (score >= 40) return "medium";
  return "low";
}
