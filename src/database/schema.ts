/**
 * SQLite schema and migrations.
 *
 * Storage engine is `node:sqlite` (built into Node 24) — no native build step,
 * no extra dependency, no separate database server. WAL mode so the bot can be
 * read by tooling while it runs.
 *
 * Migrations are forward-only, numbered, and applied inside a transaction. The
 * `schema_version` table makes replays idempotent, so a restart never re-runs a
 * migration that already landed.
 */

export const SCHEMA_VERSION = 4;

/**
 * Tables:
 *  monitor_state      — last confirmed state per Kuma monitor (restart persistence)
 *  monitor_event      — every detected transition, with the alert disposition
 *  alert_outbox       — transitions queued for Discord delivery (at-least-once)
 *  cve_seen           — dedup ledger for the security radar
 *  kev_entry          — cached CISA KEV rows
 *  cve_entry          — cached NVD rows (advisory detail + relevance score)
 *  publication        — idempotency ledger for scheduled posts
 *  repo_selection     — repo-of-the-week history (anti-repeat)
 *  repo_suggestion    — community suggestions awaiting review
 *  quiz_state         — per-user/per-channel quiz progress
 *  kv_store           — small misc state (single-instance heartbeat, cursors)
 *  discovery_candidate— passive ITK hostname candidates, review-only
 *  bug_report         — `/bug` submissions, durable so a report survives a restart
 *  rag_document       — crawled web pages (dedup by URL) for RAG retrieval
 *  rag_chunk          — chunked page text, one row per chunk
 *  rag_chunk_fts      — FTS5 full-text index over rag_chunk.content
 *
 * v2 adds bug_report plus a monitor_state index for the /status ordering query.
 * v3 adds the ITK live-watch tables (Feature E).
 * v4 adds RAG document/chunk tables crawled via the local Crawl API.
 */
const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
CREATE TABLE monitor_state (
  monitor_id        TEXT PRIMARY KEY,
  display_name      TEXT NOT NULL,
  url               TEXT,
  confirmed_status  TEXT NOT NULL DEFAULT 'unknown'
                    CHECK (confirmed_status IN ('up','down','unknown','maintenance')),
  observed_status   TEXT NOT NULL DEFAULT 'unknown'
                    CHECK (observed_status IN ('up','down','pending','maintenance','unknown')),
  last_beat_ms      INTEGER,
  last_latency_ms   INTEGER,
  last_message      TEXT,
  pending_status    TEXT,
  pending_count     INTEGER NOT NULL DEFAULT 0,
  pending_since_ms  INTEGER,
  stale             INTEGER NOT NULL DEFAULT 0,
  unreachable       INTEGER NOT NULL DEFAULT 0,
  uptime_pct_24h    REAL,
  source_updated_ms INTEGER,
  updated_ms        INTEGER NOT NULL
);

CREATE TABLE monitor_event (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id        TEXT NOT NULL,
  from_status       TEXT NOT NULL,
  to_status         TEXT NOT NULL,
  confirmed         INTEGER NOT NULL DEFAULT 0,
  reason            TEXT NOT NULL DEFAULT '',
  observed_at_ms    INTEGER NOT NULL,
  confirmed_at_ms   INTEGER,
  UNIQUE (monitor_id, from_status, to_status, observed_at_ms)
);

CREATE INDEX monitor_event_monitor_idx ON monitor_event (monitor_id, id DESC);

CREATE TABLE alert_outbox (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  monitor_id        TEXT NOT NULL,
  event_id          INTEGER REFERENCES monitor_event (id) ON DELETE SET NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('down','recovery','stale','unreachable')),
  payload_json      TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','sent','failed','skipped')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  created_ms        INTEGER NOT NULL,
  sent_ms           INTEGER,
  dedupe_key        TEXT NOT NULL UNIQUE
);

CREATE INDEX alert_outbox_pending_idx ON alert_outbox (status, id);

CREATE TABLE cve_entry (
  cve_id            TEXT PRIMARY KEY,
  published_ms      INTEGER,
  modified_ms       INTEGER,
  source_identifier TEXT,
  vuln_status       TEXT,
  description       TEXT NOT NULL DEFAULT '',
  cvss_score        REAL,
  cvss_severity     TEXT,
  cvss_vector       TEXT,
  cvss_source       TEXT,
  kev               INTEGER NOT NULL DEFAULT 0,
  kev_due_ms        INTEGER,
  kev_ransomware    TEXT,
  kev_action        TEXT,
  vendors           TEXT NOT NULL DEFAULT '[]',
  products          TEXT NOT NULL DEFAULT '[]',
  references_json   TEXT NOT NULL DEFAULT '[]',
  relevance         REAL NOT NULL DEFAULT 0,
  matched_keywords  TEXT NOT NULL DEFAULT '[]',
  first_seen_ms     INTEGER NOT NULL,
  last_seen_ms      INTEGER NOT NULL,
  digested          INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX cve_entry_published_idx ON cve_entry (published_ms DESC);
CREATE INDEX cve_entry_relevance_idx ON cve_entry (relevance DESC, published_ms DESC);

CREATE TABLE cve_seen (
  cve_id            TEXT PRIMARY KEY,
  first_seen_ms     INTEGER NOT NULL,
  source            TEXT NOT NULL DEFAULT 'nvd'
);

CREATE TABLE kev_entry (
  cve_id            TEXT PRIMARY KEY,
  vendor_project    TEXT NOT NULL DEFAULT '',
  product           TEXT NOT NULL DEFAULT '',
  name              TEXT NOT NULL DEFAULT '',
  short_description TEXT NOT NULL DEFAULT '',
  required_action   TEXT NOT NULL DEFAULT '',
  due_date          TEXT,
  date_added_ms     INTEGER,
  ransomware_use    TEXT,
  notes             TEXT,
  cwes              TEXT NOT NULL DEFAULT '[]',
  catalog_version   TEXT,
  synced_ms         INTEGER NOT NULL
);

CREATE INDEX kev_entry_added_idx ON kev_entry (date_added_ms DESC);

CREATE TABLE publication (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  job               TEXT NOT NULL,
  bucket            TEXT NOT NULL,
  channel_id        TEXT,
  message_id        TEXT,
  status            TEXT NOT NULL DEFAULT 'claimed'
                    CHECK (status IN ('claimed','published','failed','skipped')),
  detail_json       TEXT NOT NULL DEFAULT '{}',
  error             TEXT,
  claimed_ms        INTEGER NOT NULL,
  finished_ms       INTEGER,
  UNIQUE (job, bucket)
);

CREATE INDEX publication_job_idx ON publication (job, claimed_ms DESC);

CREATE TABLE repo_selection (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name         TEXT NOT NULL,
  url               TEXT NOT NULL,
  owner             TEXT NOT NULL,
  name              TEXT NOT NULL,
  description       TEXT,
  language          TEXT,
  stars             INTEGER,
  stars_this_week   INTEGER,
  forks             INTEGER,
  license           TEXT,
  topics_json       TEXT NOT NULL DEFAULT '[]',
  archived          INTEGER,
  score             REAL NOT NULL DEFAULT 0,
  rank_source       TEXT NOT NULL DEFAULT 'trending',
  trending_rank     INTEGER,
  week_key          TEXT NOT NULL,
  payload_json      TEXT NOT NULL DEFAULT '{}',
  collected_ms      INTEGER NOT NULL,
  published_ms      INTEGER,
  publication_id    INTEGER REFERENCES publication (id) ON DELETE SET NULL,
  UNIQUE (week_key, full_name)
);

CREATE INDEX repo_selection_week_idx ON repo_selection (week_key DESC);
CREATE INDEX repo_selection_fullname_idx ON repo_selection (full_name, collected_ms DESC);

CREATE TABLE repo_suggestion (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  full_name         TEXT NOT NULL,
  url               TEXT NOT NULL UNIQUE,
  owner             TEXT NOT NULL,
  name              TEXT NOT NULL,
  suggested_by      TEXT NOT NULL,
  note              TEXT,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','rejected','featured')),
  stars             INTEGER,
  language          TEXT,
  description       TEXT,
  validated_ms      INTEGER,
  created_ms        INTEGER NOT NULL
);

CREATE INDEX repo_suggestion_status_idx ON repo_suggestion (status, created_ms DESC);

CREATE TABLE quiz_state (
  user_id           TEXT PRIMARY KEY,
  score             INTEGER NOT NULL DEFAULT 0,
  answered          INTEGER NOT NULL DEFAULT 0,
  correct           INTEGER NOT NULL DEFAULT 0,
  streak            INTEGER NOT NULL DEFAULT 0,
  best_streak       INTEGER NOT NULL DEFAULT 0,
  last_question_id  TEXT,
  updated_ms        INTEGER NOT NULL
);

CREATE TABLE quiz_answer_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id           TEXT NOT NULL,
  question_id       TEXT NOT NULL,
  correct           INTEGER NOT NULL,
  answered_ms       INTEGER NOT NULL
);

CREATE INDEX quiz_answer_user_idx ON quiz_answer_log (user_id, id DESC);

CREATE TABLE kv_store (
  key               TEXT PRIMARY KEY,
  value             TEXT NOT NULL,
  updated_ms        INTEGER NOT NULL
);

CREATE TABLE discovery_candidate (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  hostname          TEXT NOT NULL,
  registrable_domain TEXT NOT NULL,
  evidence_source   TEXT NOT NULL,
  evidence_detail   TEXT NOT NULL DEFAULT '',
  first_seen_ms     INTEGER NOT NULL,
  seen_count        INTEGER NOT NULL DEFAULT 1,
  verified          INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'candidate'
                    CHECK (status IN ('candidate','verified','rejected','approved')),
  reviewed_by       TEXT,
  reviewed_ms       INTEGER,
  note              TEXT,
  UNIQUE (hostname, evidence_source)
);

CREATE INDEX discovery_candidate_status_idx ON discovery_candidate (status, hostname);
`,
  },
  {
    version: 2,
    sql: `
CREATE TABLE bug_report (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id       TEXT NOT NULL,
  reporter_tag      TEXT NOT NULL DEFAULT '',
  command           TEXT NOT NULL DEFAULT '',
  severity          TEXT NOT NULL DEFAULT 'normal'
                    CHECK (severity IN ('trivial','normal','major','critical')),
  body              TEXT NOT NULL,
  context_json      TEXT NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','acknowledged','resolved','wontfix')),
  created_ms        INTEGER NOT NULL,
  resolved_ms       INTEGER,
  resolution_note   TEXT
);

CREATE INDEX bug_report_status_idx ON bug_report (status, created_ms DESC);

CREATE INDEX monitor_state_confirmed_idx ON monitor_state (confirmed_status, display_name);
`,
  },
  {
    version: 3,
    sql: `
ALTER TABLE bug_report ADD COLUMN severity_hint TEXT;

CREATE TABLE site_watch (
  host              TEXT PRIMARY KEY,
  url               TEXT NOT NULL,
  source            TEXT NOT NULL DEFAULT 'seed' CHECK (source IN ('seed','approved','ct')),
  enabled           INTEGER NOT NULL DEFAULT 1,
  confirmed_status  TEXT NOT NULL DEFAULT 'unknown'
                    CHECK (confirmed_status IN ('up','down','degraded','unknown')),
  pending_status    TEXT,
  pending_count     INTEGER NOT NULL DEFAULT 0,
  pending_since_ms  INTEGER,
  last_status_code  INTEGER,
  last_latency_ms   INTEGER,
  last_error        TEXT,
  last_checked_ms   INTEGER,
  last_change_ms    INTEGER,
  updated_ms        INTEGER NOT NULL
);

CREATE TABLE site_watch_event (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  host              TEXT NOT NULL,
  from_status       TEXT NOT NULL,
  to_status         TEXT NOT NULL,
  reason            TEXT NOT NULL DEFAULT '',
  confirmed_at_ms   INTEGER NOT NULL,
  UNIQUE (host, from_status, to_status, confirmed_at_ms)
);

CREATE INDEX site_watch_event_host_idx ON site_watch_event (host, id DESC);

CREATE TABLE site_watch_announcement (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  host              TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('down','recovery','degraded')),
  channel_id        TEXT NOT NULL,
  message_id        TEXT,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','sent','failed','skipped')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  created_ms        INTEGER NOT NULL,
  sent_ms           INTEGER,
  dedupe_key        TEXT NOT NULL UNIQUE
);

CREATE INDEX site_watch_announcement_pending_idx ON site_watch_announcement (status, id);
`,
  },
  {
    version: 4,
    sql: `
CREATE TABLE rag_document (
  url         TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT '',
  fetched_ms  INTEGER NOT NULL
);

CREATE TABLE rag_chunk (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  url         TEXT NOT NULL REFERENCES rag_document (url) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  content     TEXT NOT NULL,
  char_start  INTEGER NOT NULL DEFAULT 0,
  char_end    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX rag_chunk_url_idx ON rag_chunk (url, chunk_index);

CREATE VIRTUAL TABLE rag_chunk_fts
  USING fts5(content, content='rag_chunk', content_rowid='id');
`,
  },
];

export function currentVersion(get: (sql: string) => unknown): number {
  const row = get("PRAGMA user_version") as { user_version?: number } | undefined;
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

export interface MigrationRunner {
  exec(sql: string): void;
  prepareGet(sql: string): () => Record<string, unknown> | undefined;
}

/**
 * Apply every migration above the current `PRAGMA user_version`.
 * Each migration runs in its own transaction; a failure leaves the version
 * untouched so the next start retries rather than half-applying.
 */
export function migrate(runner: MigrationRunner, log: (message: string) => void): number {
  runner.exec("CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const versionRow = runner.prepareGet("SELECT value FROM schema_meta WHERE key = 'engine'")();
  if (versionRow && String(versionRow.value) !== "node-sqlite") {
    throw new Error(
      `database was created by a different engine ("${String(versionRow.value)}"); refusing to open it with node:sqlite`,
    );
  }

  const current = currentVersion((sql) => runner.prepareGet(sql)());
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `database schema version ${current} is newer than this build supports (${SCHEMA_VERSION}); ` +
        "do not run an older bot against a migrated database",
    );
  }

  runner.exec("INSERT INTO schema_meta (key, value) VALUES ('engine','node-sqlite') ON CONFLICT(key) DO NOTHING");

  for (const migration of MIGRATIONS) {
    if (current >= migration.version) continue;
    runner.exec("BEGIN IMMEDIATE");
    try {
      runner.exec(migration.sql);
      runner.exec(`PRAGMA user_version = ${migration.version}`);
      runner.exec("COMMIT");
      log(`applied schema migration v${migration.version}`);
    } catch (error) {
      runner.exec("ROLLBACK");
      throw new Error(
        `schema migration v${migration.version} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return SCHEMA_VERSION;
}

export { MIGRATIONS };
