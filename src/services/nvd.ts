/**
 * NVD CVE API 2.0 client.
 *
 * Shape verified against a live response saved to data/fixtures/nvd/recent.json
 * (fetched 2026-10-26). Top level: {resultsPerPage, startIndex, totalResults,
 * format, version, timestamp, vulnerabilities:[{cve:{...}}]}.
 *
 * Timestamps arrive as "1988-10-01T04:00:00.000" — no timezone suffix. Per ES
 * semantics a bare date-time is LOCAL time, which would silently shift every
 * published date by the host offset, so we append Z explicitly.
 *
 * Rate limits: 5 requests / 30 s unauthenticated, 50 / 30 s with an API key.
 * The response carries `moreResultsInSeconds` when we are being throttled; we
 * honour it as a backoff floor rather than hammering the endpoint.
 */

import { z } from "zod";

import type { HttpClient } from "../utils/http.ts";
import { FetchError } from "../utils/http.ts";

const CvssDataSchema = z.object({
  baseScore: z.number().nullable().optional(),
  baseSeverity: z.string().nullable().optional(),
  vectorString: z.string().nullable().optional(),
});

const CvssMetricSchema = z.object({
  source: z.string().optional(),
  type: z.enum(["Primary", "Secondary"]).optional(),
  cvssData: CvssDataSchema.optional(),
});

const DescriptionItemSchema = z.object({
  lang: z.string(),
  value: z.string(),
});

const CveSchema = z.object({
  id: z.string(),
  sourceIdentifier: z.string().nullable().optional(),
  published: z.string().nullable().optional(),
  lastModified: z.string().nullable().optional(),
  vulnStatus: z.string().nullable().optional(),
  descriptions: z.array(DescriptionItemSchema).default([]),
  metrics: z
    .object({
      cvssMetricV31: z.array(CvssMetricSchema).optional(),
      cvssMetricV40: z.array(CvssMetricSchema).optional(),
      cvssMetricV30: z.array(CvssMetricSchema).optional(),
      cvssMetricV2: z
        .array(
          z.object({
            cvssData: z.object({ baseScore: z.number().nullable().optional() }).optional(),
          }),
        )
        .optional(),
    })
    .default({}),
  references: z.array(z.object({ url: z.string(), source: z.string().nullable().optional(), tags: z.array(z.string()).optional() })).default([]),
  affected: z
    .array(
      z.object({
        vendor: z.string().optional(),
        product: z.string().optional(),
        collections: z.array(z.object({ cpeVendor: z.string().optional() })).optional(),
      }),
    )
    .optional(),
});

const NvdResponseSchema = z.object({
  resultsPerPage: z.number().default(0),
  startIndex: z.number().default(0),
  totalResults: z.number().default(0),
  moreResultsInSeconds: z.number().nullable().optional(),
  timestamp: z.string().nullable().optional(),
  vulnerabilities: z.array(z.object({ cve: CveSchema })).default([]),
});

export interface CveRecord {
  cveId: string;
  publishedMs: number | null;
  modifiedMs: number | null;
  sourceIdentifier: string;
  vulnStatus: string;
  description: string;
  cvssScore: number | null;
  cvssSeverity: string | null;
  cvssVector: string | null;
  cvssSource: string | null;
  vendors: string[];
  products: string[];
  references: Array<{ url: string; tags: string[] }>;
}

export interface NvdFetchResult {
  items: CveRecord[];
  totalResults: number;
  /** Seconds the API asked us to wait before the next request, if any. */
  throttleSeconds: number | null;
  fetchedMs: number;
  /** Window actually used by `recent()` after density narrowing; absent for other calls. */
  windowHours?: number | undefined;
}

export interface NvdClientOptions {
  http: HttpClient;
  apiKey?: string | undefined;
  baseUrl?: string | undefined;
  /** Invoked once when the credential is found to be rejected and we fall back to keyless. */
  onKeyRejected?: (() => void) | undefined;
  /** Density warnings from window narrowing. */
  onWarn?: ((message: string) => void) | undefined;
}

/** "1988-10-01T04:00:00.000" → UTC epoch ms. Appends Z when no zone is present. */
export function parseApiTimestamp(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(raw);
  const normalized = hasZone ? raw : `${raw}Z`;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

function englishDescription(descriptions: Array<{ lang: string; value: string }>): string {
  const en = descriptions.find((d) => d.lang.toLowerCase() === "en" || d.lang.toLowerCase() === "eng");
  if (en) return en.value;
  return descriptions[0]?.value ?? "";
}

function pickCvss(metrics: z.infer<typeof CveSchema>["metrics"]): {
  score: number | null;
  severity: string | null;
  vector: string | null;
  source: string | null;
} {
  // Prefer v3.1 Primary, then v3.1 any, then v4.0, then v3.0, then v2 baseScore.
  const buckets: Array<Array<z.infer<typeof CvssMetricSchema>> | undefined> = [
    metrics.cvssMetricV31,
    metrics.cvssMetricV40,
    metrics.cvssMetricV30,
  ];
  for (const bucket of buckets) {
    if (!bucket || bucket.length === 0) continue;
    const primary = bucket.find((m) => m.type === "Primary") ?? bucket[0];
    if (!primary) continue;
    const data = primary.cvssData;
    if (!data) continue;
    return {
      score: data.baseScore ?? null,
      severity: data.baseSeverity ?? null,
      vector: data.vectorString ?? null,
      source: primary.source ?? null,
    };
  }
  const v2 = metrics.cvssMetricV2?.[0];
  if (v2?.cvssData?.baseScore !== undefined && v2?.cvssData?.baseScore !== null) {
    return { score: v2.cvssData.baseScore, severity: null, vector: null, source: v2.cvssData ? "v2" : null };
  }
  return { score: null, severity: null, vector: null, source: null };
}

function toRecord(cve: z.infer<typeof CveSchema>): CveRecord {
  const cvss = pickCvss(cve.metrics);
  const vendors = new Set<string>();
  const products = new Set<string>();
  for (const entry of cve.affected ?? []) {
    if (entry.vendor) vendors.add(entry.vendor);
    if (entry.product) products.add(entry.product);
    for (const collection of entry.collections ?? []) {
      if (collection.cpeVendor) vendors.add(collection.cpeVendor);
    }
  }
  return {
    cveId: cve.id,
    publishedMs: parseApiTimestamp(cve.published),
    modifiedMs: parseApiTimestamp(cve.lastModified),
    sourceIdentifier: cve.sourceIdentifier ?? "",
    vulnStatus: cve.vulnStatus ?? "",
    description: englishDescription(cve.descriptions),
    cvssScore: cvss.score,
    cvssSeverity: cvss.severity,
    cvssVector: cvss.vector,
    cvssSource: cvss.source,
    vendors: [...vendors],
    products: [...products],
    references: (cve.references ?? []).map((r) => ({ url: r.url, tags: r.tags ?? [] })),
  };
}

export class NvdClient {
  private readonly http: HttpClient;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(options: NvdClientOptions) {
    this.http = options.http;
    this.apiKey = options.apiKey ?? "";
    this.baseUrl = (options.baseUrl ?? "https://services.nvd.nist.gov/rest/json/cves/2.0").replace(/\/+$/, "");
    this.onKeyRejected = options.onKeyRejected;
    this.onWarn = options.onWarn;
  }

  private keyRejected = false;
  private adaptiveWindowHours: number | null = null;
  private readonly onKeyRejected: (() => void) | undefined;
  private readonly onWarn: ((message: string) => void) | undefined;

  private urlFor(query: Record<string, string>): string {
    // Never put the key in the query string: NVD API 2.0 requires it in the
    // `apiKey` request header and returns an empty-body 404 for `?apiKey=...`.
    // Keeping it out of the URL also keeps it out of error messages and logs.
    return `${this.baseUrl}?${new URLSearchParams(query).toString()}`;
  }

  private authHeaders(withKey: boolean): Record<string, string> | undefined {
    return withKey && this.apiKey ? { apiKey: this.apiKey } : undefined;
  }

  /**
   * True once a keyed request has come back 404 while the identical keyless
   * request works — the signature of a revoked/invalid key on NVD's API 2.0
   * (verified live 2026-10-27: garbage token and stored token returned the same
   * empty-body 404; keyless returned 200). The client drops the key for the
   * rest of the process lifetime rather than failing every sync.
   *
   * Note: the key must be sent in the `apiKey` header. NVD also returns 404 for
   * a *valid* key passed as `?apiKey=...`, which previously made every keyed
   * sync fall back to keyless mode.
   */
  get credentialRejected(): boolean {
    return this.keyRejected;
  }

  /**
   * Most recently published CVEs.
   *
   * Live-verified constraints (probes #5–#7, 2026-10-27; every deviation below
   * returns an empty-body HTTP 404):
   *  - `pubStartDate` ALONE is rejected. The boundaries are mutually required:
   *    pubStartDate + pubEndDate → 200 (total=271 for a 24 h window, 4193 for 7 d).
   *  - Accepted format is ISO with DOTTED milliseconds and Z — exactly what
   *    `toISOString()` emits. The colon-millisecond variant → 404.
   *  - Documented window maximum is 7 days; we cap at 167 h for clock skew.
   *  - **Results arrive OLDEST-FIRST, even inside a date window.** Measured: a
   *    24 h window beginning 2026-10-25T16:25 returned its first item at
   *    2026-10-25T17:17 (the window's start, not its end), and the 7 d window
   *    likewise opened at its own start. An earlier note here claimed windows
   *    were newest-first; that was wrong, and taking the head of the response
   *    would have reported yesterday's CVEs while silently missing the newest
   *    ones. Hence: request the whole window, sort descending locally, then trim.
   *  - `resultsPerPage` is capped at 2000 by NVD. When a window holds more than
   *    that, the response is TRUNCATED FROM THE FRONT — i.e. we would lose the
   *    newest items, the exact failure this feature exists to avoid. So an
   *    oversized window is halved until it fits, and the fitted size is remembered
   *    for the next sync.
   */
  async recent(count = 40, rangeHours = 24): Promise<NvdFetchResult> {
    const wanted = Math.min(Math.max(count, 1), 2000);
    let hours = Math.min(Math.max(this.adaptiveWindowHours ?? rangeHours, 1), 167);
    let result: NvdFetchResult | null = null;

    // Bounded narrowing: 167 → 83 → 41 → 20 → 10 → 5 → 2 → 1. Eight requests in
    // the worst case, and only when the feed is unusually dense.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const now = Date.now();
      result = await this.request({
        resultsPerPage: "2000",
        pubStartDate: new Date(now - hours * 3_600_000).toISOString(),
        pubEndDate: new Date(now).toISOString(),
      });
      if (result.totalResults <= 2000) break;
      this.onWarn?.(
        `NVD window of ${String(hours)}h holds ${String(result.totalResults)} CVEs (>2000 cap); halving the window`,
      );
      hours = Math.max(1, Math.floor(hours / 2));
    }

    if (result === null) throw new Error("NVD recent(): no result after window narrowing");
    this.adaptiveWindowHours = hours;

    // Newest first, explicitly — never trust upstream ordering.
    const sorted = [...result.items].sort((a, b) => (b.publishedMs ?? 0) - (a.publishedMs ?? 0));
    return {
      ...result,
      items: sorted.slice(0, wanted),
      windowHours: hours,
    };
  }

  /** Keyword search across descriptions. Sorted newest-first for the same reason `recent()` is. */
  async search(keyword: string, count = 20): Promise<NvdFetchResult> {
    const result = await this.request({
      keyword,
      resultsPerPage: String(Math.min(Math.max(count, 1), 2000)),
    });
    return { ...result, items: [...result.items].sort((a, b) => (b.publishedMs ?? 0) - (a.publishedMs ?? 0)) };
  }

  /** Single CVE by id. */
  async byId(cveId: string): Promise<CveRecord | undefined> {
    const result = await this.request({ cveId });
    return result.items[0];
  }

  private async request(query: Record<string, string>): Promise<NvdFetchResult> {
    const useKey = this.apiKey.length > 0 && !this.keyRejected;
    let json: unknown;
    try {
      json = await this.http.getJson<unknown>(this.urlFor(query), {
        headers: this.authHeaders(useKey),
      });
    } catch (error) {
      // A revoked or unactivated key 404s on NVD API 2.0 with an empty body.
      // Automatically fall back to keyless request immediately.
      if (useKey && error instanceof FetchError && error.kind === "http_4xx" && error.status === 404) {
        this.keyRejected = true;
        this.onKeyRejected?.();
        json = await this.http.getJson<unknown>(this.urlFor(query));
      } else if (error instanceof FetchError && error.kind === "http_4xx" && (error.status === 403 || error.status === 429)) {
        throw new Error(
          `NVD rejected the request (HTTP ${String(error.status)}). ` +
            (this.apiKey
              ? "The API key may be invalid or pending activation — it is emailed after request and needs activation."
              : "Unauthenticated NVD access is limited to 5 requests per 30 s. Set INFY_NVD_API_KEY for 50 per 30 s."),
        );
      }
      throw error;
    }
    const parsed = NvdResponseSchema.safeParse(json);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new Error(`unexpected NVD response shape at ${first?.path.join(".") ?? "?"}: ${first?.message ?? "invalid"}`);
    }
    return {
      items: parsed.data.vulnerabilities.map((v) => toRecord(v.cve)),
      totalResults: parsed.data.totalResults,
      throttleSeconds: parsed.data.moreResultsInSeconds ?? null,
      fetchedMs: Date.now(),
    };
  }
}
