/**
 * Uptime Kuma client.
 *
 * Verified against the live Kuma 2.5.5 on Tethys (2026-10-26), by source read and
 * by live probe — not by assumption:
 *
 * WORKING ROUTE — published status page API:
 *   GET /api/status-page/<slug>            -> {config, incidents, publicGroupList, maintenanceList}
 *   GET /api/status-page/heartbeat/<slug>  -> {heartbeatList: {[monitorId]: Beat[]}, uptimeList: {[id_24]: number}}
 *   Shapes read from server/model/{status_page,group,monitor,heartbeat}.js.
 *   Beat (public JSON) = {status, time, msg:"", ping}. Status codes:
 *   0=DOWN 1=UP 2=PENDING 3=MAINTENANCE.
 *
 * ROUTE CONSIDERED AND REJECTED — per-monitor badges:
 *   /api/badge/:id/status returns `image/svg+xml`, not JSON. Live probe of ids 1, 11
 *   and the uptime variant all returned HTTP 200 with `aria-label="N/A"`. Root cause
 *   read from api-router.js:623 `isMonitorPublic()`: it requires a row joining
 *   `monitor_group` to `group.public = 1`. On this instance `status_page`, `group`
 *   and `monitor_group` each hold 0 rows, so every badge answers N/A. Badges are
 *   gated on the same status-page membership as the page API, so a badge fallback
 *   would silently report every service as unknown. Not implemented.
 *
 * THERE IS NO OTHER READ-ONLY ROUTE. Feature A therefore requires
 * INFY_KUMA_STATUS_SLUG. We never read or write Kuma's SQLite file: it is a live
 * WAL database owned by another service, and coupling to its internals would break
 * on upgrade. When the slug is missing we raise KumaConfigError with the exact UI
 * steps rather than guessing a slug.
 */

import { z } from "zod";

import type { HttpClient } from "../utils/http.ts";
import { FetchError } from "../utils/http.ts";

/** Kuma heartbeat status codes, from server/model/heartbeat.js. */
export const KUMA_STATUS = {
  DOWN: 0,
  UP: 1,
  PENDING: 2,
  MAINTENANCE: 3,
} as const;

export type KumaStatusCode = 0 | 1 | 2 | 3;

/**
 * A source of monitor snapshots. Two implementations exist and the state machine
 * does not care which is in play:
 *  - `KumaClient`     — the published status-page HTTP API (preferred when a
 *                       status page exists; needs no filesystem access).
 *  - `KumaLocalSource` — read-only access to Kuma's own SQLite file, the route
 *                       this instance requires because it publishes no status
 *                       page. See kuma-local.ts for the full rationale.
 */
export interface StatusSource {
  readonly isConfigured: boolean;
  readonly kind: "local-db" | "status-page";
  fetchAll(): Promise<MonitorSnapshot[]>;
  ping(): Promise<{ reachable: boolean; statusPageResolvable: boolean; detail: string }>;
}

/** Normalized view of one monitor, so the state machine is route-agnostic. */
export interface MonitorSnapshot {
  id: string;
  name: string;
  url: string | null;
  type: string;
  groupName: string;
  status: KumaStatusCode;
  lastBeat: string | null;
  latencyMs: number | null;
  message: string;
  uptime24h: number | null;
  fetchedMs: number;
  /**
   * Latest beat as UTC epoch milliseconds, when the source can supply it directly.
   * Absent for the status-page route, whose `time` is parsed from its own string.
   */
  beatMs?: number | null | undefined;
}

const BeatSchema = z.object({
  status: z.number().int().min(0).max(3),
  time: z.union([z.string(), z.number()]),
  msg: z.string().default(""),
  ping: z.number().nullable().optional(),
});

const StatusPageConfigSchema = z.object({
  config: z.object({
    title: z.string(),
    description: z.string().nullable().optional(),
    slug: z.string(),
    published: z.boolean(),
  }),
  publicGroupList: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      weight: z.number().default(0),
      monitorList: z.array(
        z.object({
          id: z.number(),
          name: z.string(),
          type: z.string().default("unknown"),
          url: z.string().optional(),
        }),
      ),
    }),
  ),
  incidents: z.array(z.unknown()).default([]),
  maintenanceList: z.array(z.unknown()).default([]),
});

const HeartbeatListSchema = z.object({
  heartbeatList: z.record(z.string(), z.array(BeatSchema)).default({}),
  uptimeList: z.record(z.string(), z.number()).default({}),
});

export interface KumaClientOptions {
  baseUrl: string;
  statusSlug: string | undefined;
  http: HttpClient;
}

/** Raised when Feature A cannot run because no published status page is configured. */
export class KumaConfigError extends Error {
  readonly setupSteps: string[];

  constructor(reason: string, baseUrl: string) {
    const steps = [
      "Open Uptime Kuma in a browser: " + baseUrl,
      "Sign in, then click Status Pages in the sidebar.",
      "Create Status Page — give it a title and a slug you like (e.g. informatics).",
      "Add groups, and inside each group add the monitors you want published.",
      "Set the page to Published (top-right toggle).",
      "Copy the slug from the page URL (/status/<slug>) into INFY_KUMA_STATUS_SLUG in .env.",
      "Restart infy-chan (npm run restart).",
    ];
    super(`Uptime Kuma status page unavailable (${reason}). Setup: ${steps[0]} … ${steps[5]}`);
    this.name = "KumaConfigError";
    this.setupSteps = steps;
  }
}

export class KumaClient implements StatusSource {
  private readonly baseUrl: string;
  private readonly statusSlug: string | undefined;
  private readonly http: HttpClient;

  constructor(options: KumaClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    const slug = options.statusSlug?.trim().toLowerCase() ?? "";
    this.statusSlug = slug.length > 0 ? slug : undefined;
    this.http = options.http;
  }

  /** True when Feature A can run at all. */
  get isConfigured(): boolean {
    return this.statusSlug !== undefined;
  }

  get kind(): "local-db" | "status-page" {
    return "status-page";
  }

  get slug(): string | undefined {
    return this.statusSlug;
  }

  /** Fetch every published monitor. Throws KumaConfigError without a slug. */
  async fetchAll(): Promise<MonitorSnapshot[]> {
    if (!this.statusSlug) {
      throw new KumaConfigError("INFY_KUMA_STATUS_SLUG is empty", this.baseUrl);
    }
    const slug = this.statusSlug;
    const [configRaw, heartbeatRaw] = await Promise.all([
      this.http.getJson<unknown>(`${this.baseUrl}/api/status-page/${slug}`),
      this.http.getJson<unknown>(`${this.baseUrl}/api/status-page/heartbeat/${slug}`),
    ]);

    const config = StatusPageConfigSchema.safeParse(configRaw);
    if (!config.success) {
      const first = config.error.issues[0];
      throw new Error(
        `unexpected /api/status-page/${slug} shape at ${first?.path.join(".") ?? "?"}: ${first?.message ?? "invalid"}`,
      );
    }
    const heartbeats = HeartbeatListSchema.parse(heartbeatRaw);
    const fetchedMs = Date.now();

    if (!config.data.config.published) {
      throw new KumaConfigError(`page "${slug}" exists but is not published`, this.baseUrl);
    }

    const snapshots: MonitorSnapshot[] = [];
    for (const group of config.data.publicGroupList) {
      for (const monitor of group.monitorList) {
        const id = String(monitor.id);
        const beats = heartbeats.heartbeatList[id] ?? [];
        // The heartbeat list arrives oldest-first (Kuma reverses the DESC query).
        const latest = beats.length > 0 ? beats[beats.length - 1] : undefined;
        snapshots.push({
          id,
          name: monitor.name,
          url: monitor.url ?? null,
          type: monitor.type,
          groupName: group.name,
          status: (latest?.status ?? KUMA_STATUS.PENDING) as KumaStatusCode,
          lastBeat: latest ? String(latest.time) : null,
          latencyMs: latest?.ping ?? null,
          message: latest?.msg ?? "",
          uptime24h: heartbeats.uptimeList[`${id}_24`] ?? null,
          fetchedMs,
        });
      }
    }
    return snapshots;
  }

  /**
   * Reachability probe. `/api/entry-page` is unauthenticated and always answers on
   * 2.5.5 (verified live: 200 with `{"type":"entryPage","entryPage":null}`).
   */
  async ping(): Promise<{ reachable: boolean; statusPageResolvable: boolean; detail: string }> {
    let reachable = false;
    try {
      await this.http.get(`${this.baseUrl}/api/entry-page`, { timeoutMs: 5_000 });
      reachable = true;
    } catch (error) {
      if (error instanceof FetchError && error.kind === "http_4xx") reachable = true;
      else return { reachable: false, statusPageResolvable: false, detail: `${this.baseUrl}: ${String(error)}` };
    }
    if (!this.statusSlug) {
      return { reachable, statusPageResolvable: false, detail: "INFY_KUMA_STATUS_SLUG is not set" };
    }
    try {
      await this.http.get(`${this.baseUrl}/api/status-page/${this.statusSlug}`, { timeoutMs: 5_000 });
      return { reachable, statusPageResolvable: true, detail: `status page "${this.statusSlug}" resolves` };
    } catch (error) {
      const status = error instanceof FetchError ? (error.status ?? error.kind) : "unknown";
      return {
        reachable,
        statusPageResolvable: false,
        detail: `status page "${this.statusSlug}" not resolvable (HTTP ${String(status)})`,
      };
    }
  }
}

export function normalizeStatus(code: KumaStatusCode | number | null | undefined): "up" | "down" | "pending" | "maintenance" | "unknown" {
  if (code === KUMA_STATUS.UP) return "up";
  if (code === KUMA_STATUS.DOWN) return "down";
  if (code === KUMA_STATUS.PENDING) return "pending";
  if (code === KUMA_STATUS.MAINTENANCE) return "maintenance";
  return "unknown";
}

export function statusLabel(code: KumaStatusCode | number | null | undefined): string {
  switch (normalizeStatus(code)) {
    case "up":
      return "Up";
    case "down":
      return "Down";
    case "pending":
      return "Pending";
    case "maintenance":
      return "Maintenance";
    default:
      return "Unknown";
  }
}
