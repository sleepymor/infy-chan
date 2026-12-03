/**
 * Configuration loading and validation.
 *
 * Two tiers, deliberately separated:
 *  - CORE settings have defaults and must parse. A bad core value is a hard
 *    startup problem: it fails loud here, not later inside a request handler.
 *  - LIVE settings (Discord token / application id) are only required when
 *    actually connecting. `doctor` and the test suite run without them, and the
 *    error names exactly which variables are missing — never a value.
 *
 * No message produced by this module can contain a secret: the echo used for
 * logging goes through the redaction helpers, and validation errors quote only
 * non-secret settings.
 */

import { z } from "zod";

import { isSecretName, redactValue } from "./utils/redact.ts";
import { parseLogLevel } from "./utils/logger.ts";
import type { LogLevel } from "./utils/logger.ts";

export const ENV_PREFIX = "INFY_";

/** Settings required only to connect to Discord. */
export const LIVE_ENV_NAMES = ["INFY_DISCORD_TOKEN", "INFY_DISCORD_APPLICATION_ID"] as const;

const SNOWFLAKE = /^\d{15,25}$/;
const WALL_CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export const DEFAULT_SECURITY_KEYWORDS = [
  "windows",
  "linux kernel",
  "nginx",
  "apache",
  "openssh",
  "node.js",
  "nodejs",
  "npm",
  "python",
  "pip",
  "django",
  "flask",
  "php",
  "laravel",
  "wordpress",
  "moodle",
  "tomcat",
  "log4j",
  "curl",
  "openssl",
  "git",
  "gitlab",
  "github actions",
  "docker",
  "kubernetes",
  "mysql",
  "postgresql",
  "redis",
  "vite",
  "webpack",
  "react",
  "vs code",
  "visual studio",
  "jetbrains",
  "intellij",
  "fortinet",
  "cisco",
  "moveit",
  "citrix",
].join(",");

function booleanSchema(fallback: boolean) {
  return z
    .union([z.boolean(), z.string()])
    .default(fallback)
    .transform((value) => {
      if (typeof value === "boolean") return value;
      const v = value.trim().toLowerCase();
      if (["1", "true", "yes", "on"].includes(v)) return true;
      if (["0", "false", "no", "off", ""].includes(v)) return false;
      return fallback;
    });
}

/** name -> schema, for every INFY_* variable the bot understands. */
const Spec = {
  // --- Uptime Kuma / Feature A -------------------------------------------
  KUMA_BASE_URL: z.string().default("http://127.0.0.1:3001"),
  KUMA_STATUS_SLUG: z.string().default(""),
  /**
   * Read-only path to Kuma's own SQLite file. This is the route Feature A uses
   * when no status page is published — the same pattern the Tethys dashboard
   * runs in production. Defaults to Kuma's live DB on Tethys.
   */
  KUMA_DB_PATH: z.string().default("C:\\Apps\\uptime-kuma\\data\\kuma.db"),
  STATUS_POLL_INTERVAL_MS: z.coerce.number().int().min(15_000).max(3_600_000).default(60_000),
  /** A heartbeat older than this is STALE, not a live signal. */
  STATUS_STALE_AFTER_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(600_000),
  /** Consecutive confirmations before a transition is announced. */
  STATUS_CONFIRM_COUNT: z.coerce.number().int().min(1).max(5).default(2),
  /** Re-check delay before an unconfirmed transition is announced. */
  STATUS_CONFIRM_WINDOW_MS: z.coerce.number().int().min(1_000).max(600_000).default(20_000),
  /** Comma-separated Kuma monitor names/ids that may post alerts. Empty = all. */
  STATUS_ANNOUNCE_ALLOWLIST: z.string().default(""),
  /** Per-user cooldown on `/status refresh`. */
  STATUS_REFRESH_COOLDOWN_MS: z.coerce.number().int().min(0).max(3_600_000).default(30_000),

  // --- Feature B: security radar ------------------------------------------
  NVD_API_KEY: z.string().default(""),
  SECURITY_ENABLED: booleanSchema(true),
  SECURITY_POLL_INTERVAL_MS: z.coerce.number().int().min(300_000).max(86_400_000).default(3_600_000),
  SECURITY_DIGEST_TIMES: z.string().default("09:00,21:00"),
  SECURITY_MIN_CVSS: z.coerce.number().min(0).max(10).default(7),
  SECURITY_KEYWORDS: z.string().default(DEFAULT_SECURITY_KEYWORDS),
  SECURITY_RETENTION_DAYS: z.coerce.number().int().min(7).max(3650).default(180),
  SECURITY_MAX_ITEMS: z.coerce.number().int().min(1).max(25).default(8),

  // --- Feature C: repo of the week ---------------------------------------
  GITHUB_TOKEN: z.string().default(""),
  REPO_ENABLED: booleanSchema(true),
  REPO_WEEKDAY: z.coerce.number().int().min(0).max(6).default(1), // 0=Sun .. 6=Sat (Monday default)
  REPO_TIME: z.string().regex(WALL_CLOCK, "expected HH:MM").default("09:00"),
  REPO_CANDIDATES: z.coerce.number().int().min(3).max(40).default(15),

  // --- Personality / utilities -------------------------------------------
  QUIZ_ENABLED: booleanSchema(true),
  DAILY_ENABLED: booleanSchema(true),
  DAILY_TIME: z.string().regex(WALL_CLOCK).default("08:00"),

  // --- Discord routing (live) --------------------------------------------
  ALERT_CHANNEL_ID: z.string().default(""),
  SECURITY_CHANNEL_ID: z.string().default(""),
  REPO_CHANNEL_ID: z.string().default(""),
  ANNOUNCEMENT_CHANNEL_ID: z.string().default(""),
  OUTAGE_ROLE_ID: z.string().default(""),
  ADMIN_USER_IDS: z.string().default(""),
  /** Opt-in @everyone on ITK recovery announcements. Off by default; see publisher. */
  ANNOUNCE_EVERYONE: booleanSchema(false),

  // --- Feature E: ITK live watch -----------------------------------------
  ITK_WATCH_ENABLED: booleanSchema(true),
  /** Comma list of hosts to probe. Defaults to the ITK estate the community cares about. */
  ITK_WATCH_HOSTS: z.string().default("itk.ac.id,kuliah.itk.ac.id,gerbang.itk.ac.id"),
  /** Only hosts equal to, or ending in `.<suffix>`, may be probed. SSRF boundary. */
  ITK_WATCH_ALLOW_SUFFIXES: z.string().default("itk.ac.id,itk.id"),
  ITK_WATCH_INTERVAL_MS: z.coerce.number().int().min(60_000).max(3_600_000).default(300_000),
  ITK_WATCH_TIMEOUT_MS: z.coerce.number().int().min(2_000).max(60_000).default(8_000),
  /** Maintain one edited "live status" message in the announcement channel. */
  ITK_WATCH_BOARD: booleanSchema(true),
  ITK_WATCH_ANNOUNCE_RECOVERY: booleanSchema(true),
  /** Keep the board but suppress transition posts for hosts Kuma already monitors. */
  ITK_WATCH_SUPPRESS_KUMA_DUPS: booleanSchema(true),

  // --- Local LLM (advisory narration only; off by default) ----------------
  LLM_ENABLED: booleanSchema(false),
  LLM_BASE_URL: z.string().default("http://127.0.0.1:8090"),
  LLM_MODEL: z.string().default("local"),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  LLM_MAX_TOKENS: z.coerce.number().int().min(16).max(1024).default(768),
  LLM_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  LLM_QUEUE_DEPTH: z.coerce.number().int().min(1).max(32).default(4),
  LLM_BREAKER_THRESHOLD: z.coerce.number().int().min(1).max(20).default(3),
  LLM_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(300_000),
  LLM_FEATURES: z.string().default("status.brief,security.digest,security.explain,repo.blurb"),
  /** Generous enough for mention context plus a web evidence packet. */
  LLM_MAX_INPUT_CHARS: z.coerce.number().int().min(200).max(20_000).default(9_000),

  // --- Mention replies (opt-in; reads message text) ----------------------
  /**
   * Reply when the bot is directly @mentioned. Requires the privileged
   * Message Content intent in the Discord Developer Portal; when Discord rejects
   * it the client falls back to slash-only mode automatically.
   */
  MENTION_REPLY_ENABLED: booleanSchema(false),
  MENTION_REPLY_COOLDOWN_MS: z.coerce.number().int().min(0).max(300_000).default(15_000),
  /** Latest messages from today (in INFY_TIMEZONE) used as context. */
  MENTION_REPLY_CONTEXT_COUNT: z.coerce.number().int().min(0).max(25).default(10),
  MENTION_REPLY_MAX_CHARS: z.coerce.number().int().min(100).max(1_800).default(800),
  MENTION_REPLY_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  /** Optional conversational tone. `mesugaki` is a cheeky, playful kouhai voice. */
  MENTION_REPLY_STYLE: z.enum(["neutral", "mesugaki"]).default("neutral"),

  // --- Opt-in web research (DuckDuckGo via local Crawl API) --------------
  /**
   * The model can only answer from search snippets and page text. Sending a
   * query to DuckDuckGo leaves this machine, so the feature is off by default.
   */
  WEB_SEARCH_ENABLED: booleanSchema(false),
  /** Auto-detect current-info questions; false leaves explicit commands/URLs only. */
  WEB_SEARCH_AUTO: booleanSchema(true),
  /** Allow the model to request a search with a `SEARCH:` marker. */
  WEB_SEARCH_MODEL_INITIATED: booleanSchema(true),
  CRAWL_API_URL: z.string().default("http://127.0.0.1:3000"),
  CRAWL_API_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),
  WEB_SEARCH_MAX_RESULTS: z.coerce.number().int().min(1).max(10).default(3),
  /** 0 = snippets only; 1 = fetch the top result; 2 = try the top two. */
  WEB_SEARCH_FETCH_PAGES: z.coerce.number().int().min(0).max(2).default(1),
  WEB_SEARCH_MAX_PAGE_CHARS: z.coerce.number().int().min(500).max(8_000).default(2_500),
  WEB_SEARCH_CACHE_TTL_MS: z.coerce.number().int().min(0).max(3_600_000).default(300_000),

  // --- RAG (crawl-api + SQLite FTS5) --------------------------------------
  /** Crawl and index pages for retrieval-augmented mention answers. */
  RAG_ENABLED: booleanSchema(false),
  /** Max characters per RAG chunk. */
  RAG_CHUNK_CHARS: z.coerce.number().int().min(200).max(4_000).default(800),
  /** Overlap between adjacent RAG chunks in characters. */
  RAG_CHUNK_OVERLAP: z.coerce.number().int().min(0).max(500).default(80),
  /** Max chunks returned per RAG search. */
  RAG_MAX_CHUNKS: z.coerce.number().int().min(1).max(10).default(5),
  /** Max total context characters sent to the model per query. */
  RAG_MAX_CONTEXT_CHARS: z.coerce.number().int().min(500).max(12_000).default(3_000),

  // --- Voice / TTS (opt-in) ----------------------------------------------
  /** Join voice channels and speak text. Discord voice deps are already bundled. */
  VOICE_ENABLED: booleanSchema(false),
  /** `auto` tries Edge TTS, then falls back to local Windows SAPI. */
  VOICE_TTS_PROVIDER: z.enum(["auto", "edge", "sapi"]).default("auto"),
  /** Python executable used for `python -m edge_tts`. */
  VOICE_TTS_PYTHON: z.string().default("python"),
  VOICE_TTS_VOICE_ID: z.string().default("id-ID-GadisNeural"),
  VOICE_TTS_VOICE_EN: z.string().default("en-US-AriaNeural"),
  VOICE_TTS_SAPI_VOICE: z.string().default("Microsoft Zira Desktop"),
  VOICE_TTS_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(20_000),
  /** Hard cap on spoken characters; long replies are cut at a sentence boundary. */
  VOICE_TTS_MAX_CHARS: z.coerce.number().int().min(50).max(800).default(500),
  /** Edge TTS pitch shift in Hz. Positive is higher/younger; SAPI ignores pitch. */
  VOICE_TTS_PITCH_HZ: z.coerce.number().int().min(-50).max(50).default(0),
  /** Speech rate shift in percent. Positive is faster; negative is slower. */
  VOICE_TTS_RATE_PERCENT: z.coerce.number().int().min(-50).max(50).default(0),
  /** Leave the voice channel after this long without speech. 0 = stay connected. */
  VOICE_IDLE_DISCONNECT_MS: z.coerce.number().int().min(0).max(3_600_000).default(300_000),
  /** Speak mention replies in the current voice channel when connected. */
  VOICE_SPEAK_MENTIONS: booleanSchema(false),
  /** Optional RVC timbre conversion after Edge/SAPI TTS. */
  VOICE_RVC_ENABLED: booleanSchema(false),
  /** Python from the RVC virtual environment (not the Edge TTS Python). */
  VOICE_RVC_PYTHON: z.string().default(".rvc-venv/Scripts/python.exe"),
  /** Directory containing Applio's core.py. */
  VOICE_RVC_APPLIO_DIR: z.string().default("rvc/Applio-main"),
  VOICE_RVC_MODEL_PATH: z.string().default("rvc/models/miku/model.pth"),
  VOICE_RVC_INDEX_PATH: z.string().default("rvc/models/miku/model.index"),
  /** Semitone shift applied by RVC. 0 keeps the TTS pitch. */
  VOICE_RVC_PITCH: z.coerce.number().int().min(-24).max(24).default(0),
  /** How strongly the model's feature index influences the result. */
  VOICE_RVC_INDEX_RATE: z.coerce.number().min(0).max(1).default(0.5),
  VOICE_RVC_F0_METHOD: z.enum(["rmvpe", "fcpe", "crepe"]).default("rmvpe"),
  /** Protect consonants from RVC artifacts; 0..0.5. */
  VOICE_RVC_PROTECT: z.coerce.number().min(0).max(0.5).default(0.33),
  /** RVC is slower than TTS; keep this separate from the TTS timeout. */
  VOICE_RVC_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(120_000),

  // --- Storage / runtime --------------------------------------------------
  DB_PATH: z.string().default("data/infy-chan.db"),
  LOG_LEVEL: z.string().default("info"),
  LOG_FILE: z.string().default(""),
  TIMEZONE: z.string().default("Asia/Makassar"),
  HTTP_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
  HTTP_USER_AGENT: z
    .string()
    .default("infy-chan/0.1 (+self-hosted Informatics community bot; contact: local admin)"),
  TEST_MODE: booleanSchema(false),
  SCHEDULER_ENABLED: booleanSchema(true),
} satisfies Record<string, z.ZodType>;

const LIVE_ONLY_KEYS = new Set(["DISCORD_TOKEN", "DISCORD_APPLICATION_ID", "DISCORD_GUILD_ID", "DISCORD_GUILD_IDS"]);

export interface CoreConfig {
  kumaBaseUrl: string;
  kumaStatusSlug: string;
  kumaDbPath: string;
  statusPollIntervalMs: number;
  statusStaleAfterMs: number;
  statusConfirmCount: number;
  statusConfirmWindowMs: number;
  /** Monitor names/ids allowed to post transition alerts. Empty = every monitor. */
  statusAnnounceAllowlist: string[];
  statusRefreshCooldownMs: number;
  securityEnabled: boolean;
  securityPollIntervalMs: number;
  securityDigestTimes: string[];
  securityMinCvss: number;
  securityKeywords: string[];
  securityRetentionDays: number;
  securityMaxItems: number;
  /** Feature E: active HTTP probes of the ITK estate. */
  itkWatchEnabled: boolean;
  itkWatchHosts: string[];
  itkWatchAllowSuffixes: string[];
  itkWatchIntervalMs: number;
  itkWatchTimeoutMs: number;
  itkWatchBoard: boolean;
  itkWatchAnnounceRecovery: boolean;
  itkWatchSuppressKumaDups: boolean;
  /** Opt-in @everyone on ITK recovery announcements. */
  announceEveryone: boolean;
  /** Advisory narration; every call site degrades to its deterministic text. */
  llmEnabled: boolean;
  llmBaseUrl: string;
  llmModel: string;
  llmTimeoutMs: number;
  llmMaxTokens: number;
  llmConcurrency: number;
  llmQueueDepth: number;
  llmBreakerThreshold: number;
  llmBreakerCooldownMs: number;
  llmFeatures: string[];
  llmMaxInputChars: number;
  /** Opt-in mention replies; the only path that reads message content. */
  mentionReplyEnabled: boolean;
  mentionReplyCooldownMs: number;
  mentionReplyContextCount: number;
  mentionReplyMaxChars: number;
  mentionReplyTimeoutMs: number;
  mentionReplyStyle: "neutral" | "mesugaki";
  /** Opt-in DuckDuckGo research through the local Crawl API. */
  webSearchEnabled: boolean;
  webSearchAuto: boolean;
  webSearchModelInitiated: boolean;
  crawlApiUrl: string;
  crawlApiTimeoutMs: number;
  webSearchMaxResults: number;
  webSearchFetchPages: number;
  webSearchMaxPageChars: number;
  webSearchCacheTtlMs: number;
  /** RAG: crawl and index pages for retrieval-augmented mention answers. */
  ragEnabled: boolean;
  ragChunkChars: number;
  ragChunkOverlap: number;
  ragMaxChunks: number;
  ragMaxContextChars: number;
  /** Voice channel + TTS; off by default because it needs voice permissions. */
  voiceEnabled: boolean;
  voiceTtsProvider: "auto" | "edge" | "sapi";
  voiceTtsPython: string;
  voiceTtsVoiceId: string;
  voiceTtsVoiceEn: string;
  voiceTtsSapiVoice: string;
  voiceTtsTimeoutMs: number;
  voiceTtsMaxChars: number;
  voiceTtsPitchHz: number;
  voiceTtsRatePercent: number;
  voiceIdleDisconnectMs: number;
  voiceSpeakMentions: boolean;
  voiceRvcEnabled: boolean;
  voiceRvcPython: string;
  voiceRvcApplioDir: string;
  voiceRvcModelPath: string;
  voiceRvcIndexPath: string;
  voiceRvcPitch: number;
  voiceRvcIndexRate: number;
  voiceRvcF0Method: "rmvpe" | "fcpe" | "crepe";
  voiceRvcProtect: number;
  voiceRvcTimeoutMs: number;
  repoEnabled: boolean;
  repoWeekday: number;
  repoTime: string;
  repoCandidates: number;
  quizEnabled: boolean;
  dailyEnabled: boolean;
  dailyTime: string;
  dbPath: string;
  logLevel: LogLevel;
  logFile: string;
  timezone: string;
  httpTimeoutMs: number;
  httpUserAgent: string;
  testMode: boolean;
  schedulerEnabled: boolean;
  adminUserIds: string[];
  outageRoleId: string | undefined;
  alertChannelId: string | undefined;
  securityChannelId: string | undefined;
  repoChannelId: string | undefined;
  announcementChannelId: string | undefined;
  nvdApiKey: string;
  githubToken: string;
}

export interface DiscordConfig {
  token: string;
  applicationId: string;
  /** Every guild the bot serves. Empty = register commands globally. */
  guildIds: string[];
  /** Primary guild (first entry of `guildIds`), kept for single-guild call sites. */
  guildId: string | undefined;
}

export interface LoadedConfig {
  core: CoreConfig;
  discord: DiscordConfig | undefined;
  /** Missing live settings; empty when the bot can connect. */
  missingForLive: string[];
  /** Problems found in non-secret settings. Non-fatal by design; `doctor` prints them. */
  issues: string[];
  /** Redacted echo of every INFY_* variable. Safe to log. */
  redacted: Record<string, string>;
}

function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "0.0.0.0", "::1"]);

/** True when a base URL would send us over the public internet to reach Kuma. */
export function isPublicHost(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (LOOPBACK.has(host)) return false;
    if (host.endsWith(".local") || host === "host.docker.internal" || host.endsWith(".ts.net")) return false;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      return !(
        host.startsWith("10.") ||
        host.startsWith("127.") ||
        host.startsWith("192.168.") ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(host)
      );
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `host` is a bare hostname inside one of the allowed suffixes.
 *
 * This is the SSRF boundary for the ITK live watch: no scheme, no port, no
 * path, no IP literal, no wildcard, and no lookalike such as
 * `itk.ac.id.evil.com`. A host must equal a suffix or end in `.<suffix>`.
 */
export function isAllowedWatchHost(host: string, suffixes: readonly string[]): boolean {
  const clean = host.trim().toLowerCase();
  if (clean.length === 0 || clean.length > 253) return false;
  if (!/^[a-z0-9.-]+$/.test(clean)) return false;
  if (clean.startsWith(".") || clean.endsWith(".") || clean.includes("..")) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(clean)) return false;
  for (const raw of suffixes) {
    const suffix = raw.trim().toLowerCase().replace(/^\./, "");
    if (suffix.length === 0) continue;
    if (clean === suffix) return true;
    if (clean.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

/** Redact every INFY_* value that looks like a secret; keep the rest verbatim. */export function redactEnv(env: Record<string, string | undefined>, prefix: string = ENV_PREFIX): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(prefix) || value === undefined) continue;
    out[key] = isSecretName(key) ? redactValue(value) : value;
  }
  return out;
}

/**
 * Parse an environment (defaults to `process.env`) into a validated config.
 * Never throws for missing live settings — see `missingForLive`.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): LoadedConfig {
  const issues: string[] = [];
  const raw: Record<string, string | undefined> = {};
  for (const key of Object.keys(Spec)) {
    const value = env[`${ENV_PREFIX}${key}`];
    raw[key] = value === undefined || value === "" ? undefined : value;
  }
  raw.DISCORD_TOKEN = env.INFY_DISCORD_TOKEN || undefined;
  raw.DISCORD_APPLICATION_ID = env.INFY_DISCORD_APPLICATION_ID || undefined;
  raw.DISCORD_GUILD_ID = env.INFY_DISCORD_GUILD_ID || undefined;
  raw.DISCORD_GUILD_IDS = env.INFY_DISCORD_GUILD_IDS || undefined;

  const parsed: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(Spec)) {
    const value = raw[key];
    const result = schema.safeParse(value);
    if (result.success) {
      parsed[key] = result.data;
      continue;
    }
    const detail = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(value)"}: ${issue.message}`)
      .join("; ");
    if (value === undefined) {
      if (!LIVE_ONLY_KEYS.has(key)) issues.push(`${ENV_PREFIX}${key} is required but not set — ${detail}`);
    } else {
      issues.push(`${ENV_PREFIX}${key} is invalid — ${detail}`);
    }
    parsed[key] = undefined;
  }

  // Live-only keys are validated here so a malformed snowflake is still reported.
  const applicationIdRaw = raw.DISCORD_APPLICATION_ID;
  if (applicationIdRaw !== undefined && !SNOWFLAKE.test(applicationIdRaw)) {
    issues.push(`${ENV_PREFIX}DISCORD_APPLICATION_ID "${applicationIdRaw}" is not a valid Discord snowflake id.`);
    parsed.DISCORD_APPLICATION_ID = undefined;
  } else {
    parsed.DISCORD_APPLICATION_ID = applicationIdRaw;
  }

  // Guild IDs accept both the legacy single value and the comma-separated list;
  // invalid entries are dropped so one typo cannot break the other servers.
  const discordGuildIds: string[] = [];
  const addGuildIds = (key: string, value: string): void => {
    for (const candidate of splitList(value)) {
      if (!SNOWFLAKE.test(candidate)) {
        issues.push(`${ENV_PREFIX}${key} contains "${candidate}", which is not a valid Discord snowflake id.`);
        continue;
      }
      if (!discordGuildIds.includes(candidate)) discordGuildIds.push(candidate);
    }
  };
  if (raw.DISCORD_GUILD_ID !== undefined) addGuildIds("DISCORD_GUILD_ID", raw.DISCORD_GUILD_ID);
  if (raw.DISCORD_GUILD_IDS !== undefined) addGuildIds("DISCORD_GUILD_IDS", raw.DISCORD_GUILD_IDS);
  parsed.DISCORD_GUILD_ID = discordGuildIds[0];

  const timezone = String(parsed.TIMEZONE ?? "Asia/Makassar");
  let effectiveTimezone = timezone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date(0));
  } catch {
    issues.push(`INFY_TIMEZONE "${timezone}" is not a valid IANA timezone; falling back to Asia/Makassar.`);
    effectiveTimezone = "Asia/Makassar";
  }

  const kumaBaseUrl = normalizeBaseUrl(String(parsed.KUMA_BASE_URL ?? "http://127.0.0.1:3001"));
  try {
    const url = new URL(kumaBaseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      issues.push(`INFY_KUMA_BASE_URL must use http(s); got "${url.protocol}".`);
    }
  } catch {
    issues.push(`INFY_KUMA_BASE_URL "${kumaBaseUrl}" is not a valid URL.`);
  }
  if (isPublicHost(kumaBaseUrl)) {
    issues.push(
      `INFY_KUMA_BASE_URL targets a public host (${kumaBaseUrl}). Uptime Kuma must not be exposed publicly; ` +
        "point this at the loopback address instead.",
    );
  }

  const statusAnnounceAllowlist = splitList(String(parsed.STATUS_ANNOUNCE_ALLOWLIST ?? ""));

  // Discord's @everyone role id is the guild id. Operators often paste a guild
  // id here by mistake, which turns every outage alert into an @everyone ping.
  // Refuse it unless the operator explicitly opted into everyone pings.
  let outageRoleId = optionalString(parsed.OUTAGE_ROLE_ID);
  if (outageRoleId && discordGuildIds.includes(outageRoleId)) {
    issues.push(
      "INFY_OUTAGE_ROLE_ID is the guild/@everyone role id, not a pingable outage role; ignoring it so alerts cannot ping the whole server.",
    );
    outageRoleId = undefined;
  }

  const digestTimes = splitList(String(parsed.SECURITY_DIGEST_TIMES ?? "")).filter((value) => WALL_CLOCK.test(value));
  if (digestTimes.length === 0 && String(parsed.SECURITY_DIGEST_TIMES ?? "").trim() !== "") {
    issues.push("INFY_SECURITY_DIGEST_TIMES contained no valid HH:MM entries; the digest schedule is disabled.");
  }

  // --- ITK live watch ----------------------------------------------------
  const itkWatchAllowSuffixes = splitList(String(parsed.ITK_WATCH_ALLOW_SUFFIXES ?? ""))
    .map((s) => s.trim().toLowerCase().replace(/^\./, ""))
    .filter((s) => /^[a-z0-9.-]+$/.test(s));
  const itkWatchHosts: string[] = [];
  for (const rawHost of splitList(String(parsed.ITK_WATCH_HOSTS ?? ""))) {
    const host = rawHost.trim().toLowerCase();
    if (isAllowedWatchHost(host, itkWatchAllowSuffixes)) {
      itkWatchHosts.push(host);
    } else {
      issues.push(
        `INFY_ITK_WATCH_HOSTS entry "${rawHost}" is outside the allowed suffixes (${itkWatchAllowSuffixes.join(", ") || "none"}); ignoring it.`,
      );
    }
  }
  if (itkWatchHosts.length === 0 && itkWatchAllowSuffixes.length === 0) {
    issues.push("INFY_ITK_WATCH_ALLOW_SUFFIXES is empty; ITK live watch cannot probe anything.");
  }

  // --- Local LLM ---------------------------------------------------------
  const llmBaseUrl = normalizeBaseUrl(String(parsed.LLM_BASE_URL ?? "http://127.0.0.1:8090"));
  let llmEnabled = parsed.LLM_ENABLED === true;
  try {
    const url = new URL(llmBaseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      issues.push(`INFY_LLM_BASE_URL must use http(s); got "${url.protocol}".`);
      llmEnabled = false;
    }
  } catch {
    issues.push(`INFY_LLM_BASE_URL "${llmBaseUrl}" is not a valid URL; the LLM layer is disabled.`);
    llmEnabled = false;
  }
  if (llmEnabled && isPublicHost(llmBaseUrl)) {
    // The whole point is that prompts never leave this machine. A public
    // endpoint silently contradicts the documented privacy posture, so refuse
    // to enable the client rather than trusting an operator to remember.
    issues.push(
      `INFY_LLM_BASE_URL targets a public host (${llmBaseUrl}); local inference only — the LLM layer is disabled.`,
    );
    llmEnabled = false;
  }

  // --- Mention replies ---------------------------------------------------
  const mentionReplyEnabled = parsed.MENTION_REPLY_ENABLED === true;
  const llmFeatures = splitList(String(parsed.LLM_FEATURES ?? ""));
  if (mentionReplyEnabled) {
    if (!llmEnabled) {
      issues.push(
        "INFY_MENTION_REPLY_ENABLED=true but the local LLM is disabled; mentions will receive the deterministic fallback text.",
      );
    } else if (!llmFeatures.includes("chat.mention")) {
      // The mention toggle is itself an explicit operator opt-in, so treat it
      // as authorisation for this one feature instead of failing silently.
      llmFeatures.push("chat.mention");
    }
  }

  // --- Web research ------------------------------------------------------
  const crawlApiUrl = normalizeBaseUrl(String(parsed.CRAWL_API_URL ?? "http://127.0.0.1:3000"));
  let webSearchEnabled = parsed.WEB_SEARCH_ENABLED === true;
  try {
    const url = new URL(crawlApiUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      issues.push(`INFY_CRAWL_API_URL must use http(s); got "${url.protocol}".`);
      webSearchEnabled = false;
    } else if (isPublicHost(crawlApiUrl)) {
      issues.push(
        `INFY_CRAWL_API_URL targets a public host (${crawlApiUrl}); it must stay on loopback or a private address.`,
      );
      webSearchEnabled = false;
    }
  } catch {
    issues.push(`INFY_CRAWL_API_URL "${crawlApiUrl}" is not a valid URL; web search is disabled.`);
    webSearchEnabled = false;
  }
  if (webSearchEnabled && !llmEnabled) {
    issues.push("INFY_WEB_SEARCH_ENABLED=true but the local LLM is disabled; web search needs the model to answer.");
    webSearchEnabled = false;
  }
  if (webSearchEnabled && !mentionReplyEnabled) {
    issues.push("INFY_WEB_SEARCH_ENABLED=true but mention replies are disabled; web search is only used there.");
  }

  // --- RAG validation ------------------------------------------------------
  const ragEnabled = parsed.RAG_ENABLED === true;
  if (ragEnabled && !webSearchEnabled) {
    issues.push("INFY_RAG_ENABLED=true but web search is disabled; RAG needs the Crawl API.");
  }
  if (ragEnabled && !mentionReplyEnabled) {
    issues.push("INFY_RAG_ENABLED=true but mention replies are disabled; RAG is only used there.");
  }

  const core: CoreConfig = {
    kumaBaseUrl,
    kumaStatusSlug: String(parsed.KUMA_STATUS_SLUG ?? "").trim().toLowerCase(),
    kumaDbPath: String(parsed.KUMA_DB_PATH ?? "").trim(),
    statusPollIntervalMs: numberOr(parsed.STATUS_POLL_INTERVAL_MS, 60_000),
    statusStaleAfterMs: numberOr(parsed.STATUS_STALE_AFTER_MS, 600_000),
    statusConfirmCount: numberOr(parsed.STATUS_CONFIRM_COUNT, 2),
    statusConfirmWindowMs: numberOr(parsed.STATUS_CONFIRM_WINDOW_MS, 20_000),
    statusAnnounceAllowlist,
    statusRefreshCooldownMs: numberOr(parsed.STATUS_REFRESH_COOLDOWN_MS, 30_000),
    securityEnabled: parsed.SECURITY_ENABLED === true,
    securityPollIntervalMs: numberOr(parsed.SECURITY_POLL_INTERVAL_MS, 3_600_000),
    securityDigestTimes: digestTimes,
    securityMinCvss: numberOr(parsed.SECURITY_MIN_CVSS, 7),
    securityKeywords: splitList(String(parsed.SECURITY_KEYWORDS ?? "")).map((k) => k.toLowerCase()),
    securityRetentionDays: numberOr(parsed.SECURITY_RETENTION_DAYS, 180),
    securityMaxItems: numberOr(parsed.SECURITY_MAX_ITEMS, 8),
    itkWatchEnabled: parsed.ITK_WATCH_ENABLED === true,
    itkWatchHosts,
    itkWatchAllowSuffixes,
    itkWatchIntervalMs: numberOr(parsed.ITK_WATCH_INTERVAL_MS, 300_000),
    itkWatchTimeoutMs: numberOr(parsed.ITK_WATCH_TIMEOUT_MS, 8_000),
    itkWatchBoard: parsed.ITK_WATCH_BOARD === true,
    itkWatchAnnounceRecovery: parsed.ITK_WATCH_ANNOUNCE_RECOVERY === true,
    itkWatchSuppressKumaDups: parsed.ITK_WATCH_SUPPRESS_KUMA_DUPS === true,
    announceEveryone: parsed.ANNOUNCE_EVERYONE === true,
    llmEnabled,
    llmBaseUrl,
    llmModel: String(parsed.LLM_MODEL ?? "local"),
    llmTimeoutMs: numberOr(parsed.LLM_TIMEOUT_MS, 20_000),
    llmMaxTokens: numberOr(parsed.LLM_MAX_TOKENS, 768),
    llmConcurrency: numberOr(parsed.LLM_CONCURRENCY, 1),
    llmQueueDepth: numberOr(parsed.LLM_QUEUE_DEPTH, 4),
    llmBreakerThreshold: numberOr(parsed.LLM_BREAKER_THRESHOLD, 3),
    llmBreakerCooldownMs: numberOr(parsed.LLM_BREAKER_COOLDOWN_MS, 300_000),
    llmFeatures,
    llmMaxInputChars: numberOr(parsed.LLM_MAX_INPUT_CHARS, 1_500),
    mentionReplyEnabled,
    mentionReplyCooldownMs: numberOr(parsed.MENTION_REPLY_COOLDOWN_MS, 15_000),
    mentionReplyContextCount: numberOr(parsed.MENTION_REPLY_CONTEXT_COUNT, 10),
    mentionReplyMaxChars: numberOr(parsed.MENTION_REPLY_MAX_CHARS, 800),
    mentionReplyTimeoutMs: numberOr(parsed.MENTION_REPLY_TIMEOUT_MS, 30_000),
    mentionReplyStyle: (parsed.MENTION_REPLY_STYLE === "mesugaki" ? "mesugaki" : "neutral"),
    webSearchEnabled,
    webSearchAuto: parsed.WEB_SEARCH_AUTO === true,
    webSearchModelInitiated: parsed.WEB_SEARCH_MODEL_INITIATED === true,
    crawlApiUrl,
    crawlApiTimeoutMs: numberOr(parsed.CRAWL_API_TIMEOUT_MS, 20_000),
    webSearchMaxResults: numberOr(parsed.WEB_SEARCH_MAX_RESULTS, 3),
    webSearchFetchPages: numberOr(parsed.WEB_SEARCH_FETCH_PAGES, 1),
    webSearchMaxPageChars: numberOr(parsed.WEB_SEARCH_MAX_PAGE_CHARS, 2_500),
    webSearchCacheTtlMs: numberOr(parsed.WEB_SEARCH_CACHE_TTL_MS, 300_000),
    ragEnabled: parsed.RAG_ENABLED === true && webSearchEnabled,
    ragChunkChars: numberOr(parsed.RAG_CHUNK_CHARS, 800),
    ragChunkOverlap: numberOr(parsed.RAG_CHUNK_OVERLAP, 80),
    ragMaxChunks: numberOr(parsed.RAG_MAX_CHUNKS, 5),
    ragMaxContextChars: numberOr(parsed.RAG_MAX_CONTEXT_CHARS, 3_000),
    voiceEnabled: parsed.VOICE_ENABLED === true,
    voiceTtsProvider: String(parsed.VOICE_TTS_PROVIDER ?? "auto") as "auto" | "edge" | "sapi",
    voiceTtsPython: String(parsed.VOICE_TTS_PYTHON ?? "python"),
    voiceTtsVoiceId: String(parsed.VOICE_TTS_VOICE_ID ?? "id-ID-GadisNeural"),
    voiceTtsVoiceEn: String(parsed.VOICE_TTS_VOICE_EN ?? "en-US-AriaNeural"),
    voiceTtsSapiVoice: String(parsed.VOICE_TTS_SAPI_VOICE ?? "Microsoft Zira Desktop"),
    voiceTtsTimeoutMs: numberOr(parsed.VOICE_TTS_TIMEOUT_MS, 20_000),
    voiceTtsMaxChars: numberOr(parsed.VOICE_TTS_MAX_CHARS, 500),
    voiceTtsPitchHz: numberOr(parsed.VOICE_TTS_PITCH_HZ, 0),
    voiceTtsRatePercent: numberOr(parsed.VOICE_TTS_RATE_PERCENT, 0),
    voiceIdleDisconnectMs: numberOr(parsed.VOICE_IDLE_DISCONNECT_MS, 300_000),
    voiceSpeakMentions: parsed.VOICE_SPEAK_MENTIONS === true,
    voiceRvcEnabled: parsed.VOICE_RVC_ENABLED === true,
    voiceRvcPython: String(parsed.VOICE_RVC_PYTHON ?? ".rvc-venv/Scripts/python.exe"),
    voiceRvcApplioDir: String(parsed.VOICE_RVC_APPLIO_DIR ?? "rvc/Applio-main"),
    voiceRvcModelPath: String(parsed.VOICE_RVC_MODEL_PATH ?? "rvc/models/miku/model.pth"),
    voiceRvcIndexPath: String(parsed.VOICE_RVC_INDEX_PATH ?? "rvc/models/miku/model.index"),
    voiceRvcPitch: numberOr(parsed.VOICE_RVC_PITCH, 0),
    voiceRvcIndexRate: numberOr(parsed.VOICE_RVC_INDEX_RATE, 0.5),
    voiceRvcF0Method:
      parsed.VOICE_RVC_F0_METHOD === "fcpe"
        ? "fcpe"
        : parsed.VOICE_RVC_F0_METHOD === "crepe"
          ? "crepe"
          : "rmvpe",
    voiceRvcProtect: numberOr(parsed.VOICE_RVC_PROTECT, 0.33),
    voiceRvcTimeoutMs: numberOr(parsed.VOICE_RVC_TIMEOUT_MS, 120_000),
    repoEnabled: parsed.REPO_ENABLED === true,
    repoWeekday: numberOr(parsed.REPO_WEEKDAY, 1),
    repoTime: String(parsed.REPO_TIME ?? "09:00"),
    repoCandidates: numberOr(parsed.REPO_CANDIDATES, 15),
    quizEnabled: parsed.QUIZ_ENABLED === true,
    dailyEnabled: parsed.DAILY_ENABLED === true,
    dailyTime: String(parsed.DAILY_TIME ?? "08:00"),
    dbPath: String(parsed.DB_PATH ?? "data/infy-chan.db"),
    logLevel: parseLogLevel(String(parsed.LOG_LEVEL ?? "info")),
    logFile: String(parsed.LOG_FILE ?? ""),
    timezone: effectiveTimezone,
    httpTimeoutMs: numberOr(parsed.HTTP_TIMEOUT_MS, 15_000),
    httpUserAgent: String(parsed.HTTP_USER_AGENT ?? "infy-chan/0.1"),
    testMode: parsed.TEST_MODE === true,
    schedulerEnabled: parsed.SCHEDULER_ENABLED === true,
    adminUserIds: splitList(String(parsed.ADMIN_USER_IDS ?? "")),
    outageRoleId,
    alertChannelId: optionalString(parsed.ALERT_CHANNEL_ID),
    securityChannelId: optionalString(parsed.SECURITY_CHANNEL_ID),
    repoChannelId: optionalString(parsed.REPO_CHANNEL_ID),
    announcementChannelId: optionalString(parsed.ANNOUNCEMENT_CHANNEL_ID),
    nvdApiKey: String(parsed.NVD_API_KEY ?? ""),
    githubToken: String(parsed.GITHUB_TOKEN ?? ""),
  };

  const token = raw.DISCORD_TOKEN;
  const applicationId = parsed.DISCORD_APPLICATION_ID;
  const missingForLive: string[] = [];
  if (!token) missingForLive.push("INFY_DISCORD_TOKEN");
  if (!applicationId) missingForLive.push("INFY_DISCORD_APPLICATION_ID");

  const discord: DiscordConfig | undefined =
    token && typeof applicationId === "string"
      ? { token, applicationId, guildIds: discordGuildIds, guildId: discordGuildIds[0] }
      : undefined;

  return { core, discord, missingForLive, issues, redacted: redactEnv(env) };
}

/** Throw with an actionable message when live settings are absent. */
export function requireDiscord(config: LoadedConfig): DiscordConfig {
  if (config.discord) return config.discord;
  const missing = config.missingForLive.length > 0 ? config.missingForLive : [...LIVE_ENV_NAMES];
  throw new Error(
    `Cannot connect to Discord: missing ${missing.join(", ")}. ` +
      "Copy .env.example to .env, fill in the bot credentials, then re-run `npm run doctor`.",
  );
}

/** Alerting/publishing needs a channel; without one, say so instead of guessing. */
export function requireChannel(config: LoadedConfig, which: "alert" | "security" | "repo" | "announcement"): string {
  const map = {
    alert: [config.core.alertChannelId, "INFY_ALERT_CHANNEL_ID"],
    security: [config.core.securityChannelId, "INFY_SECURITY_CHANNEL_ID"],
    repo: [config.core.repoChannelId, "INFY_REPO_CHANNEL_ID"],
    announcement: [config.core.announcementChannelId, "INFY_ANNOUNCEMENT_CHANNEL_ID"],
  } as const;
  const [id, name] = map[which];
  if (!id) throw new Error(`${name} is not configured, so the ${which} publisher cannot run.`);
  return id;
}

/** Human-readable, secret-free summary for `doctor` and startup logs. */
export function configSummary(config: LoadedConfig): string[] {
  const c = config.core;
  return [
    `kuma base: ${c.kumaBaseUrl}`,
    `kuma status slug: ${c.kumaStatusSlug || "<not set>"}`,
    `kuma db (read-only): ${c.kumaDbPath || "<not set>"}`,
    `kuma source: ${c.kumaStatusSlug ? "status-page API" : c.kumaDbPath ? "local DB (read-only)" : "<none — Feature A dormant>"}`,
    `status poll: ${c.statusPollIntervalMs}ms · stale after ${c.statusStaleAfterMs}ms · confirm x${c.statusConfirmCount} · alerts ${c.statusAnnounceAllowlist.length > 0 ? c.statusAnnounceAllowlist.join(", ") : "all monitors"}`,
    `security: ${c.securityEnabled ? `on · every ${c.securityPollIntervalMs}ms · digest ${c.securityDigestTimes.join(", ") || "none"} · min CVSS ${c.securityMinCvss} · NVD key ${c.nvdApiKey ? "set" : "unset (optional)"}` : "off"}`,
    `repo of week: ${c.repoEnabled ? `on · weekday ${c.repoWeekday} @ ${c.repoTime} ${c.timezone} · GitHub token ${c.githubToken ? "set" : "unset (optional)"}` : "off"}`,
    `channels: alert ${c.alertChannelId ?? "<unset>"} · security ${c.securityChannelId ?? "<unset>"} · repo ${c.repoChannelId ?? "<unset>"} · announcement ${c.announcementChannelId ?? `<unset — falls back to ${c.alertChannelId ? "alert" : "none"}>`}`,
    `itk watch: ${c.itkWatchEnabled ? `on · every ${c.itkWatchIntervalMs}ms · ${c.itkWatchHosts.join(", ") || "no valid hosts"} · board ${c.itkWatchBoard ? "on" : "off"} · recovery ping ${c.announceEveryone ? "@everyone (opt-in)" : c.outageRoleId ? "role" : "none"}` : "off"}`,
    `llm: ${c.llmEnabled ? `on · ${c.llmBaseUrl} · model ${c.llmModel} · features ${c.llmFeatures.join(", ") || "none"}` : "off"}`,
    `mention replies: ${c.mentionReplyEnabled ? `on · today's last ${c.mentionReplyContextCount} msgs · cooldown ${c.mentionReplyCooldownMs}ms · needs Message Content intent` : "off"}`,
    `web search: ${c.webSearchEnabled ? `on · DuckDuckGo via ${c.crawlApiUrl} · auto ${c.webSearchAuto ? "on" : "off"} · model marker ${c.webSearchModelInitiated ? "on" : "off"} · top ${c.webSearchMaxResults} · pages ${c.webSearchFetchPages}` : "off"}`,
    `voice: ${c.voiceEnabled ? `on · TTS ${c.voiceTtsProvider} · mention speech ${c.voiceSpeakMentions ? "on" : "off"} · idle leave ${c.voiceIdleDisconnectMs}ms` : "off"}`,
    `utilities: quiz ${c.quizEnabled ? "on" : "off"} · daily ${c.dailyEnabled ? `on @ ${c.dailyTime}` : "off"}`,
    `db: ${c.dbPath}`,
    `log: ${c.logLevel}${c.logFile ? ` -> ${c.logFile}` : " (stdout only)"}`,
    `timezone: ${c.timezone}`,
    `scheduler: ${c.schedulerEnabled ? "enabled" : "DISABLED (commands only)"}`,
    `discord: ${config.discord ? `configured (application ${config.discord.applicationId}, scope ${config.discord.guildIds.length > 0 ? `guilds ${config.discord.guildIds.join(", ")}` : "global"})` : `not configured — missing ${config.missingForLive.join(", ")}`}`,
    `test mode: ${c.testMode ? "ON (no production posts)" : "off"}`,
  ];
}
