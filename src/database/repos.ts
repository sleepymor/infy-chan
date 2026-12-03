/**
 * Repositories for the remaining tables: security cache, publications,
 * repo selections/suggestions, quiz state, kv, discovery.
 *
 * Same pattern as MonitorRepo: plain methods over prepared statements, no ORM.
 * Every multi-row write is the caller's responsibility to wrap in a transaction.
 */

import type { Database } from "./index.ts";
import type { CveRecord } from "../services/nvd.ts";
import type { KevRecord } from "../services/cisa-kev.ts";
import type { ScoredCve } from "../services/relevance.ts";
import type { TrendingRepo } from "../services/github-trending.ts";

export interface PublicationRow {
  id: number;
  job: string;
  bucket: string;
  channelId: string | null;
  messageId: string | null;
  status: "claimed" | "published" | "failed" | "skipped";
  detailJson: string;
  error: string | null;
  claimedMs: number;
  finishedMs: number | null;
}

export class SecurityRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /** Insert-or-ignore a CVE. Returns true when it was newly seen. */
  upsertCve(scored: ScoredCve): boolean {
    const cve = scored.cve;
    const existing = this.db.get<{ cve_id: string }>("SELECT cve_id FROM cve_entry WHERE cve_id = ?", cve.cveId);
    this.db.run(
      `INSERT INTO cve_entry (
        cve_id, published_ms, modified_ms, source_identifier, vuln_status, description,
        cvss_score, cvss_severity, cvss_vector, cvss_source,
        kev, kev_due_ms, kev_ransomware, kev_action,
        vendors, products, references_json,
        relevance, matched_keywords, first_seen_ms, last_seen_ms, digested
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)
      ON CONFLICT(cve_id) DO UPDATE SET
        modified_ms=excluded.modified_ms, description=excluded.description,
        cvss_score=excluded.cvss_score, cvss_severity=excluded.cvss_severity, cvss_vector=excluded.cvss_vector,
        kev=excluded.kev, kev_due_ms=excluded.kev_due_ms, kev_ransomware=excluded.kev_ransomware, kev_action=excluded.kev_action,
        vendors=excluded.vendors, products=excluded.products,
        relevance=excluded.relevance, matched_keywords=excluded.matched_keywords,
        last_seen_ms=excluded.last_seen_ms`,
      cve.cveId,
      cve.publishedMs,
      cve.modifiedMs,
      cve.sourceIdentifier,
      cve.vulnStatus,
      cve.description,
      cve.cvssScore,
      cve.cvssSeverity,
      cve.cvssVector,
      cve.cvssSource,
      scored.kev ? 1 : 0,
      scored.kevDueMs,
      scored.ransomwareUse,
      scored.kevAction,
      JSON.stringify(cve.vendors),
      JSON.stringify(cve.products),
      JSON.stringify(cve.references),
      scored.score,
      JSON.stringify(scored.matchedKeywords),
      Date.now(),
      Date.now(),
    );
    // On conflict the DO UPDATE clause never touches first_seen_ms, so an
    // existing row keeps its original value; a fresh row gets now() from the
    // bind above. `existing` is only needed for the return flag.
    return existing === undefined;
  }

  upsertKev(records: readonly KevRecord[], catalogVersion: string): void {
    const now = Date.now();
    for (const r of records) {
      this.db.run(
        `INSERT INTO kev_entry (cve_id, vendor_project, product, name, short_description, required_action,
          due_date, date_added_ms, ransomware_use, notes, cwes, catalog_version, synced_ms)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(cve_id) DO UPDATE SET
           vendor_project=excluded.vendor_project, product=excluded.product, name=excluded.name,
           short_description=excluded.short_description, required_action=excluded.required_action,
           due_date=excluded.due_date, date_added_ms=excluded.date_added_ms, ransomware_use=excluded.ransomware_use,
           notes=excluded.notes, cwes=excluded.cwes, catalog_version=excluded.catalog_version, synced_ms=excluded.synced_ms`,
        r.cveId,
        r.vendorProject,
        r.product,
        r.name,
        r.shortDescription,
        r.requiredAction,
        r.dueDate !== null ? String(r.dueDate) : null,
        r.dateAddedMs,
        r.ransomwareUse,
        "",
        JSON.stringify(r.cwes),
        catalogVersion,
        now,
      );
    }
  }

  getKev(cveId: string): KevRecord | undefined {
    const row = this.db.get<Record<string, unknown>>("SELECT * FROM kev_entry WHERE cve_id = ?", cveId);
    return row ? kevFromRow(row) : undefined;
  }

  kevIndex(): Map<string, KevRecord> {
    const rows = this.db.all<Record<string, unknown>>("SELECT * FROM kev_entry");
    const out = new Map<string, KevRecord>();
    for (const row of rows) {
      const rec = kevFromRow(row);
      out.set(rec.cveId, rec);
    }
    return out;
  }

  recentUndigested(limit: number, minScore: number): Array<{ cveId: string; relevance: number }> {
    return this.db
      .all<{ cveId: string; relevance: number }>(
        "SELECT cve_id AS cveId, relevance FROM cve_entry WHERE digested = 0 AND relevance >= ? ORDER BY relevance DESC, last_seen_ms DESC LIMIT ?",
        minScore,
        limit,
      )
      .map((r) => ({ cveId: String(r.cveId), relevance: Number(r.relevance) }));
  }

  markDigested(cveIds: readonly string[]): void {
    for (const id of cveIds) this.db.run("UPDATE cve_entry SET digested = 1 WHERE cve_id = ?", id);
  }

  getByCveId(cveId: string): CveRecord | undefined {
    const row = this.db.get<Record<string, unknown>>("SELECT * FROM cve_entry WHERE cve_id = ?", cveId);
    return row ? cveFromRow(row) : undefined;
  }

  purgeOlderThan(days: number): number {
    const cutoff = Date.now() - days * 86_400_000;
    const result = this.db.run("DELETE FROM cve_entry WHERE last_seen_ms < ?", cutoff);
    return result.changes;
  }
}

export class PublicationRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /**
   * Claim a publication slot. Returns false when the bucket was already
   * claimed/published, which makes scheduled posts idempotent across restarts.
   */
  claim(job: string, bucket: string, channelId: string | null, detail: unknown): number | null {
    try {
      const result = this.db.run(
        "INSERT INTO publication (job, bucket, channel_id, status, detail_json, claimed_ms) VALUES (?,?,?,'claimed',?,?)",
        job,
        bucket,
        channelId,
        JSON.stringify(detail ?? {}),
        Date.now(),
      );
      return result.lastInsertRowid;
    } catch {
      return null; // UNIQUE(job,bucket) — already claimed.
    }
  }

  markPublished(id: number, messageId: string | null): void {
    this.db.run("UPDATE publication SET status='published', message_id=?, finished_ms=? WHERE id=?", messageId, Date.now(), id);
  }

  markFailed(id: number, error: string): void {
    this.db.run("UPDATE publication SET status='failed', error=?, finished_ms=? WHERE id=?", error, Date.now(), id);
  }

  markSkipped(id: number, reason: string): void {
    this.db.run("UPDATE publication SET status='skipped', error=?, finished_ms=? WHERE id=?", reason, Date.now(), id);
  }

  /** Release a claim so a later run can retry (used when publish throws before send). */
  release(id: number, error: string): void {
    this.db.run("UPDATE publication SET status='failed', error=? WHERE id=?", error, id);
  }

  lastPublished(job: string): PublicationRow | undefined {
    const row = this.db.get<Record<string, unknown>>(
      "SELECT * FROM publication WHERE job=? AND status='published' ORDER BY id DESC LIMIT 1",
      job,
    );
    return row ? publicationFromRow(row) : undefined;
  }
}

export class RepoRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  recordSelection(weekKey: string, repo: TrendingRepo, score: number, rank: number, source: string, published: boolean): void {
    this.db.run(
      `INSERT INTO repo_selection (
        full_name, url, owner, name, description, language, stars, stars_this_week, forks,
        license, topics_json, archived, score, rank_source, trending_rank, week_key, payload_json, collected_ms, published_ms
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(week_key, full_name) DO UPDATE SET
        score=excluded.score, trending_rank=excluded.trending_rank, published_ms=excluded.published_ms`,
      repo.fullName,
      repo.url,
      repo.owner,
      repo.name,
      repo.description,
      repo.language,
      repo.stars,
      repo.starsThisPeriod,
      repo.forks,
      null,
      JSON.stringify([]),
      repo.archived ? 1 : 0,
      score,
      source,
      rank,
      weekKey,
      JSON.stringify(repo),
      Date.now(),
      published ? Date.now() : null,
    );
  }

  /** Recently featured repos for anti-repeat, keyed by full_name. */
  recentlyFeatured(nowMs: number, withinMs: number): Map<string, number> {
    const cutoff = nowMs - withinMs;
    const rows = this.db.all<{ full_name: string; collected_ms: number }>(
      "SELECT full_name, collected_ms FROM repo_selection WHERE published_ms IS NOT NULL AND collected_ms >= ? ORDER BY collected_ms DESC",
      cutoff,
    );
    const out = new Map<string, number>();
    for (const row of rows) {
      if (!out.has(row.full_name)) out.set(row.full_name, Number(row.collected_ms));
    }
    return out;
  }

  addSuggestion(fullName: string, url: string, suggestedBy: string, note: string | null): { id: number; existed: boolean } {
    const [owner, name] = fullName.split("/");
    try {
      const result = this.db.run(
        `INSERT INTO repo_suggestion (full_name, url, owner, name, suggested_by, note, status, created_ms)
         VALUES (?,?,?,?,?,?, 'pending', ?)`,
        fullName,
        url,
        owner ?? "",
        name ?? "",
        suggestedBy,
        note,
        Date.now(),
      );
      return { id: result.lastInsertRowid, existed: false };
    } catch {
      const existing = this.db.get<{ id: number; status: string }>(
        "SELECT id, status FROM repo_suggestion WHERE url = ?",
        url,
      );
      return { id: Number(existing?.id ?? 0), existed: true };
    }
  }

  pendingSuggestions(limit = 20): Array<{ id: number; fullName: string; url: string; note: string | null; suggestedBy: string }> {
    return this.db
      .all<Record<string, unknown>>(
        "SELECT id, full_name, url, note, suggested_by FROM repo_suggestion WHERE status='pending' ORDER BY created_ms DESC LIMIT ?",
        limit,
      )
      .map((r) => ({
        id: Number(r.id),
        fullName: String(r.full_name),
        url: String(r.url),
        note: r.note !== null ? String(r.note) : null,
        suggestedBy: String(r.suggested_by),
      }));
  }

  approvedSuggestionMap(): Map<string, { note: string | null; stars: number | null }> {
    const rows = this.db.all<Record<string, unknown>>(
      "SELECT full_name, note, stars FROM repo_suggestion WHERE status IN ('approved','featured')",
    );
    const out = new Map<string, { note: string | null; stars: number | null }>();
    for (const row of rows) {
      out.set(String(row.full_name), {
        note: row.note !== null ? String(row.note) : null,
        stars: row.stars !== null ? Number(row.stars) : null,
      });
    }
    return out;
  }

  setSuggestionStatus(id: number, status: "approved" | "rejected" | "featured", reviewedBy: string): boolean {
    const result = this.db.run(
      "UPDATE repo_suggestion SET status=?, reviewed_by=?, reviewed_ms=? WHERE id=?",
      status,
      reviewedBy,
      Date.now(),
      id,
    );
    return result.changes > 0;
  }
}

export class KvRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  get(key: string): string | undefined {
    const row = this.db.get<{ value: string }>("SELECT value FROM kv_store WHERE key = ?", key);
    return row?.value;
  }

  set(key: string, value: string): void {
    this.db.run(
      "INSERT INTO kv_store (key, value, updated_ms) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_ms=excluded.updated_ms",
      key,
      value,
      Date.now(),
    );
  }

  delete(key: string): void {
    this.db.run("DELETE FROM kv_store WHERE key = ?", key);
  }

  getNumber(key: string): number | undefined {
    const raw = this.get(key);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
}

function kevFromRow(row: Record<string, unknown>): KevRecord {
  return {
    cveId: String(row.cve_id),
    vendorProject: String(row.vendor_project ?? ""),
    product: String(row.product ?? ""),
    name: String(row.name ?? ""),
    shortDescription: String(row.short_description ?? ""),
    requiredAction: String(row.required_action ?? ""),
    dueDate: row.due_date !== null && row.due_date !== undefined ? Number(row.due_date) : null,
    dateAddedMs: row.date_added_ms !== null ? Number(row.date_added_ms) : null,
    ransomwareUse: String(row.ransomware_use ?? "Unknown"),
    cwes: safeArray(row.cwes),
    referenceUrl: null,
  };
}

function cveFromRow(row: Record<string, unknown>): CveRecord {
  return {
    cveId: String(row.cve_id),
    publishedMs: row.published_ms !== null ? Number(row.published_ms) : null,
    modifiedMs: row.modified_ms !== null ? Number(row.modified_ms) : null,
    sourceIdentifier: String(row.source_identifier ?? ""),
    vulnStatus: String(row.vuln_status ?? ""),
    description: String(row.description ?? ""),
    cvssScore: row.cvss_score !== null ? Number(row.cvss_score) : null,
    cvssSeverity: row.cvss_severity !== null ? String(row.cvss_severity) : null,
    cvssVector: row.cvss_vector !== null ? String(row.cvss_vector) : null,
    cvssSource: row.cvss_source !== null ? String(row.cvss_source) : null,
    vendors: safeArray(row.vendors),
    products: safeArray(row.products),
    references: [],
  };
}

function publicationFromRow(row: Record<string, unknown>): PublicationRow {
  return {
    id: Number(row.id),
    job: String(row.job),
    bucket: String(row.bucket),
    channelId: row.channel_id !== null ? String(row.channel_id) : null,
    messageId: row.message_id !== null ? String(row.message_id) : null,
    status: String(row.status) as PublicationRow["status"],
    detailJson: String(row.detail_json ?? "{}"),
    error: row.error !== null ? String(row.error) : null,
    claimedMs: Number(row.claimed_ms),
    finishedMs: row.finished_ms !== null ? Number(row.finished_ms) : null,
  };
}

function safeArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}
