/**
 * Feature B — Security Radar.
 *
 * Pulls NVD CVEs and the CISA KEV catalog, scores them for local relevance, and
 * publishes a digest. Advisory only: this is general security intelligence, never
 * a claim that any of it affects ITK systems or this host. Every published embed
 * carries that framing.
 *
 * Idempotency: each digest run claims a (job, bucket) row in `publication`. If the
 * process dies mid-publish, the claim survives and the next run skips the bucket
 * rather than double-posting. KEV is the stronger signal, so KEV-listed CVEs are
 * force-included regardless of CVSS floor.
 */

import type { Logger } from "../utils/logger.ts";
import type { NvdClient } from "../services/nvd.ts";
import type { KevClient } from "../services/cisa-kev.ts";
import type { RelevanceScorer, ScoredCve } from "../services/relevance.ts";
import type { SecurityRepo, PublicationRepo, KvRepo } from "../database/repos.ts";
import { hourKey } from "../utils/time.ts";

export interface SecurityFeatureOptions {
  nvd: NvdClient;
  kev: KevClient;
  scorer: RelevanceScorer;
  securityRepo: SecurityRepo;
  publicationRepo: PublicationRepo;
  kv: KvRepo;
  logger: Logger;
  minCvss: number;
  maxItems: number;
  retentionDays: number;
}

export interface SyncResult {
  fetched: number;
  inserted: number;
  updated: number;
  scored: number;
  kevCount: number;
  catalogVersion: string | null;
  errors: string[];
}

export interface DigestResult {
  published: boolean;
  skippedReason: string | null;
  itemCount: number;
  bucket: string;
}

export class SecurityFeature {
  private readonly options: SecurityFeatureOptions;
  /** In-memory throttle floor learned from NVD's moreResultsInSeconds. */
  private throttleUntilMs = 0;

  constructor(options: SecurityFeatureOptions) {
    this.options = options;
  }

  /**
   * Refresh both feeds. Never throws: a failing upstream degrades to "stale cache"
   * rather than killing the scheduler. Errors are reported in the result and logged.
   */
  async sync(): Promise<SyncResult> {
    const { nvd, kev, scorer, securityRepo, kv, logger } = this.options;
    const result: SyncResult = {
      fetched: 0,
      inserted: 0,
      updated: 0,
      scored: 0,
      kevCount: 0,
      catalogVersion: null,
      errors: [],
    };

    // KEV first: it drives the force-include rule and the +50 scoring bonus.
    let kevIndex: ReturnType<SecurityRepo["kevIndex"]> = new Map();
    try {
      const catalog = await kev.fetch();
      securityRepo.upsertKev(catalog.items, catalog.catalogVersion);
      kevIndex = securityRepo.kevIndex();
      result.kevCount = catalog.items.length;
      result.catalogVersion = catalog.catalogVersion;
      kv.set("security.kev.catalogVersion", catalog.catalogVersion);
      logger.info("kev catalog synced", { count: catalog.items.length, version: catalog.catalogVersion });
    } catch (error) {
      const message = `CISA KEV fetch failed: ${errorMessage(error)}`;
      result.errors.push(message);
      logger.warn(message);
      kevIndex = securityRepo.kevIndex(); // fall back to the cached catalog
      result.kevCount = kevIndex.size;
    }

    if (Date.now() < this.throttleUntilMs) {
      result.errors.push(`NVD throttled until ${new Date(this.throttleUntilMs).toISOString()}; skipping this cycle`);
      logger.warn("nvd throttled, skipping fetch");
      return result;
    }

    try {
      const recent = await nvd.recent(60, 24);
      result.fetched = recent.items.length;
      if (recent.throttleSeconds && recent.throttleSeconds > 0) {
        this.throttleUntilMs = Date.now() + recent.throttleSeconds * 1000;
      }
      const scored = scorer.scoreAll(recent.items, kevIndex);
      result.scored = scored.length;
      for (const item of scored) {
        const isNew = securityRepo.upsertCve(item);
        if (isNew) result.inserted += 1;
        else result.updated += 1;
      }
      // Track every CVE we have ever heard of, even unscored ones.
      kv.set("security.lastSyncMs", String(Date.now()));
      kv.set("security.lastSync.totalResults", String(recent.totalResults));
      logger.info("nvd sync complete", {
        fetched: result.fetched,
        scored: result.scored,
        inserted: result.inserted,
        updated: result.updated,
      });
    } catch (error) {
      const message = `NVD fetch failed: ${errorMessage(error)}`;
      result.errors.push(message);
      logger.warn(message);
    }

    const purged = securityRepo.purgeOlderThan(this.options.retentionDays);
    if (purged > 0) logger.info("purged stale cve rows", { purged });

    return result;
  }

  /**
   * Build and publish the digest for this hour bucket. Claims the bucket first so
   * a restart never double-posts.
   */
  async runDigest(send: (items: readonly ScoredCve[]) => Promise<string | null>): Promise<DigestResult> {
    const { securityRepo, publicationRepo, logger } = this.options;
    const bucket = `digest-${hourKey(Date.now())}`;
    const claim = publicationRepo.claim("security-digest", bucket, null, { bucket });
    if (claim === null) {
      logger.info("digest bucket already claimed, skipping", { bucket });
      return { published: false, skippedReason: "already-published", itemCount: 0, bucket };
    }

    try {
      const items = this.topItems();
      if (items.length === 0) {
        publicationRepo.markSkipped(claim, "no items above the relevance floor");
        logger.info("digest skipped: nothing above the floor", { bucket });
        return { published: false, skippedReason: "no-items", itemCount: 0, bucket };
      }
      const messageId = await send(items);
      publicationRepo.markPublished(claim, messageId);
      securityRepo.markDigested(items.map((i) => i.cve.cveId));
      logger.info("digest published", { bucket, items: items.length, messageId });
      return { published: true, skippedReason: null, itemCount: items.length, bucket };
    } catch (error) {
      publicationRepo.markFailed(claim, errorMessage(error));
      logger.warn("digest failed", { bucket, error: errorMessage(error) });
      return { published: false, skippedReason: errorMessage(error), itemCount: 0, bucket };
    }
  }

  /** Highest-relevance items currently in cache, respecting the floor. */
  topItems(limit = this.options.maxItems): ScoredCve[] {
    const { securityRepo, scorer } = this.options;
    const kevIndex = securityRepo.kevIndex();
    const rows = securityRepo.recentUndigested(limit * 3, 0);
    const out: ScoredCve[] = [];
    for (const row of rows) {
      const cve = securityRepo.getByCveId(row.cveId);
      if (!cve) continue;
      const scored = scorer.score(cve, kevIndex.get(cve.cveId) ?? null);
      if (scored) out.push(scored);
    }
    out.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.cve.cveId.localeCompare(b.cve.cveId)));
    return out.slice(0, limit);
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
