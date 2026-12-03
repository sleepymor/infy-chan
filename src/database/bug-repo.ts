/**
 * Repository: bug reports (`/bug`) and ITK discovery candidates.
 *
 * `/bug` writes here rather than to a channel so a report survives a restart and
 * an admin can triage from `/bug list`. Discovery candidates are review-only:
 * nothing in this table is ever auto-promoted into monitoring.
 */

import type { Database } from "./index.ts";

export interface BugReport {
  id: number;
  reporterId: string;
  reporterTag: string;
  command: string;
  severity: "trivial" | "normal" | "major" | "critical";
  body: string;
  contextJson: string;
  status: "open" | "acknowledged" | "resolved" | "wontfix";
  createdMs: number;
  resolvedMs: number | null;
  resolutionNote: string | null;
  /** Optional LLM triage hint (e.g. "major — affects every command"). */
  severityHint: string | null;
}

export interface DiscoveryCandidate {
  id: number;
  hostname: string;
  registrableDomain: string;
  evidenceSource: string;
  evidenceDetail: string;
  firstSeenMs: number;
  seenCount: number;
  verified: boolean;
  status: "candidate" | "verified" | "rejected" | "approved";
  reviewedBy: string | null;
  reviewedMs: number | null;
  note: string | null;
}

const SEVERITIES = new Set(["trivial", "normal", "major", "critical"]);

export class BugRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  open(input: {
    reporterId: string;
    reporterTag: string;
    command: string;
    severity: string;
    body: string;
    context?: unknown;
  }): number {
    const severity = SEVERITIES.has(input.severity) ? input.severity : "normal";
    const result = this.db.run(
      `INSERT INTO bug_report (reporter_id, reporter_tag, command, severity, body, context_json, status, created_ms)
       VALUES (?,?,?,?,?,?, 'open', ?)`,
      input.reporterId,
      input.reporterTag,
      input.command,
      severity,
      input.body,
      JSON.stringify(input.context ?? {}),
      Date.now(),
    );
    return result.lastInsertRowid;
  }

  list(status: "open" | "all" = "open", limit = 15): BugReport[] {
    const rows =
      status === "all"
        ? this.db.all<Record<string, unknown>>(
            "SELECT * FROM bug_report ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, created_ms DESC LIMIT ?",
            limit,
          )
        : this.db.all<Record<string, unknown>>(
            "SELECT * FROM bug_report WHERE status = 'open' ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, created_ms DESC LIMIT ?",
            limit,
          );
    return rows.map(rowToBug);
  }

  get(id: number): BugReport | undefined {
    const row = this.db.get<Record<string, unknown>>("SELECT * FROM bug_report WHERE id = ?", id);
    return row ? rowToBug(row) : undefined;
  }

  setStatus(id: number, status: BugReport["status"], note: string | null): boolean {
    const resolved = status === "resolved" || status === "wontfix" ? Date.now() : null;
    const result = this.db.run(
      "UPDATE bug_report SET status = ?, resolved_ms = ?, resolution_note = ? WHERE id = ?",
      status,
      resolved,
      note,
      id,
    );
    return result.changes > 0;
  }

  countOpen(): number {
    const row = this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM bug_report WHERE status = 'open'");
    return Number(row?.n ?? 0);
  }

  /** Store an advisory severity hint. Never changes the reporter's severity. */
  setSeverityHint(id: number, hint: string): boolean {
    const result = this.db.run("UPDATE bug_report SET severity_hint = ? WHERE id = ?", hint, id);
    return result.changes > 0;
  }
}

export class DiscoveryRepo {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  /** Record an observation. Repeat sightings bump the counter, never duplicate. */
  observe(input: { hostname: string; registrableDomain: string; source: string; detail?: string }): void {
    const now = Date.now();
    try {
      this.db.run(
        `INSERT INTO discovery_candidate (hostname, registrable_domain, evidence_source, evidence_detail, first_seen_ms, seen_count, verified, status)
         VALUES (?,?,?,?,?,1,0,'candidate')`,
        input.hostname,
        input.registrableDomain,
        input.source,
        input.detail ?? "",
        now,
      );
    } catch {
      // UNIQUE(hostname, evidence_source) — same hostname seen from the same source.
      this.db.run(
        "UPDATE discovery_candidate SET seen_count = seen_count + 1, evidence_detail = COALESCE(NULLIF(?, ''), evidence_detail) WHERE hostname = ? AND evidence_source = ?",
        input.detail ?? "",
        input.hostname,
        input.source,
      );
    }
  }

  list(status: DiscoveryCandidate["status"] | "all" = "candidate", limit = 50): DiscoveryCandidate[] {
    const rows =
      status === "all"
        ? this.db.all<Record<string, unknown>>(
            "SELECT * FROM discovery_candidate ORDER BY seen_count DESC, hostname LIMIT ?",
            limit,
          )
        : this.db.all<Record<string, unknown>>(
            "SELECT * FROM discovery_candidate WHERE status = ? ORDER BY seen_count DESC, hostname LIMIT ?",
            status,
            limit,
          );
    return rows.map(rowToCandidate);
  }

  review(id: number, status: DiscoveryCandidate["status"], reviewedBy: string, note: string | null): boolean {
    const verified = status === "verified" || status === "approved" ? 1 : 0;
    const result = this.db.run(
      "UPDATE discovery_candidate SET status = ?, reviewed_by = ?, reviewed_ms = ?, note = ?, verified = ? WHERE id = ?",
      status,
      reviewedBy,
      Date.now(),
      note,
      verified,
      id,
    );
    return result.changes > 0;
  }
}

function rowToBug(row: Record<string, unknown>): BugReport {
  return {
    id: Number(row.id),
    reporterId: String(row.reporter_id),
    reporterTag: String(row.reporter_tag ?? ""),
    command: String(row.command ?? ""),
    severity: String(row.severity ?? "normal") as BugReport["severity"],
    body: String(row.body ?? ""),
    contextJson: String(row.context_json ?? "{}"),
    status: String(row.status ?? "open") as BugReport["status"],
    createdMs: Number(row.created_ms),
    resolvedMs: row.resolved_ms !== null && row.resolved_ms !== undefined ? Number(row.resolved_ms) : null,
    resolutionNote: row.resolution_note !== null && row.resolution_note !== undefined ? String(row.resolution_note) : null,
    severityHint: row.severity_hint !== null && row.severity_hint !== undefined ? String(row.severity_hint) : null,
  };
}

function rowToCandidate(row: Record<string, unknown>): DiscoveryCandidate {
  return {
    id: Number(row.id),
    hostname: String(row.hostname),
    registrableDomain: String(row.registrable_domain ?? ""),
    evidenceSource: String(row.evidence_source),
    evidenceDetail: String(row.evidence_detail ?? ""),
    firstSeenMs: Number(row.first_seen_ms),
    seenCount: Number(row.seen_count ?? 1),
    verified: Number(row.verified ?? 0) !== 0,
    status: String(row.status ?? "candidate") as DiscoveryCandidate["status"],
    reviewedBy: row.reviewed_by !== null && row.reviewed_by !== undefined ? String(row.reviewed_by) : null,
    reviewedMs: row.reviewed_ms !== null && row.reviewed_ms !== undefined ? Number(row.reviewed_ms) : null,
    note: row.note !== null && row.note !== undefined ? String(row.note) : null,
  };
}
