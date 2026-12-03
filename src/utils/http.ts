/**
 * Outbound HTTP with timeouts, bounded retries, exponential backoff + jitter,
 * and a simple per-host politeness gate.
 *
 * Design notes:
 * - Only idempotent GETs are retried. A retried POST would double-count.
 * - 429 honours Retry-After when the upstream provides it.
 * - 4xx other than 429 is permanent: no retry, and the caller can distinguish
 *   "unsupported/missing endpoint" from "server had a bad day".
 * - Every failure carries a stable `kind` so callers can map it to a user-facing
 *   state (stale / unreachable / unsupported) instead of guessing from messages.
 */

import { isSecretName, redactValue, scrubText } from "./redact.ts";

export type FetchErrorKind =
  | "timeout"
  | "network"
  | "http_429"
  | "http_4xx"
  | "http_5xx"
  | "parse"
  | "aborted";

export class FetchError extends Error {
  readonly kind: FetchErrorKind;
  readonly status: number | undefined;
  readonly url: string;
  readonly attempts: number;

  constructor(options: {
    kind: FetchErrorKind;
    url: string;
    status?: number | undefined;
    attempts: number;
    message: string;
    cause?: unknown;
  }) {
    super(scrubText(options.message, []), { cause: options.cause });
    this.name = "FetchError";
    this.kind = options.kind;
    this.url = options.url;
    this.status = options.status;
    this.attempts = options.attempts;
  }
}

export interface RetryPolicy {
  /** Total attempts including the first. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 800, maxDelayMs: 8000 };

export interface HttpClientOptions {
  userAgent: string;
  timeoutMs?: number | undefined;
  retry?: RetryPolicy | undefined;
  /** Minimum interval between requests to the same origin. */
  minIntervalMs?: number | undefined;
  /** Injectable for tests. Defaults to global fetch. */
  fetchImpl?: typeof fetch | undefined;
  /** Injectable sleep so tests do not wait on real timers. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Random source for backoff jitter. */
  jitter?: () => number | undefined;
  onWarn?: (message: string, fields: Record<string, unknown>) => void;
}

export interface RequestOptions {
  headers?: Record<string, string> | undefined;
  timeoutMs?: number | undefined;
  retry?: RetryPolicy | undefined;
  /** Set when a caller deliberately wants the raw response text. */
  accept?: string | undefined;
  /**
   * Truncate the response body after this many characters. Guards against a
   * hostname probe pulling a multi-megabyte asset into memory just to check
   * that it answers. Default: unlimited.
   */
  maxBytes?: number | undefined;
  /**
   * Redirect policy for `fetch`. Defaults to `follow`. Active probing sets
   * `manual` so an allowlisted host cannot redirect the bot to an arbitrary
   * (including private) address.
   */
  redirect?: "follow" | "manual" | "error" | undefined;
}

export interface HttpResponse {
  status: number;
  ok: boolean;
  url: string;
  headers: Record<string, string>;
  text: string;
  /** Wall milliseconds spent, useful for latency telemetry in logs. */
  elapsedMs: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MIN_INTERVAL_MS = 0;

export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

export function classifyStatus(status: number): FetchErrorKind | "ok" {
  if (status >= 200 && status < 300) return "ok";
  if (status === 429) return "http_429";
  if (status >= 400 && status < 500) return "http_4xx";
  if (status >= 500) return "http_5xx";
  return "http_4xx";
}

function parseRetryAfter(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120_000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0), 120_000);
  return undefined;
}

export function safeHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = isSecretName(key) ? redactValue(value) : value;
  }
  return out;
}

export class HttpClient {
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly retry: RetryPolicy;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly jitter: () => number | undefined;
  private readonly onWarn: HttpClientOptions["onWarn"];
  private readonly lastHit = new Map<string, number>();

  constructor(options: HttpClientOptions) {
    this.userAgent = options.userAgent;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.jitter = options.jitter ?? Math.random;
    this.onWarn = options.onWarn;
  }

  backoffDelay(attempt: number, retryAfterMs?: number | undefined): number {
    if (retryAfterMs !== undefined) return retryAfterMs;
    const exp = this.retry.baseDelayMs * 2 ** (attempt - 1);
    const capped = Math.min(exp, this.retry.maxDelayMs);
    // Full jitter: uniform in (capped/2, capped].
    const j = this.jitter() ?? 0.5;
    return Math.max(1, Math.floor(capped / 2 + j * (capped / 2)));
  }

  private async gate(origin: string): Promise<void> {
    if (this.minIntervalMs <= 0) return;
    const last = this.lastHit.get(origin);
    const now = Date.now();
    if (last !== undefined) {
      const wait = last + this.minIntervalMs - now;
      if (wait > 0) await this.sleep(wait);
    }
    this.lastHit.set(origin, Date.now());
  }

  async get(url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    const policy = options.retry ?? this.retry;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const origin = originOf(url);
    let lastError: FetchError | undefined;

    for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
      const started = Date.now();
      await this.gate(origin);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "GET",
          redirect: options.redirect ?? "follow",
          signal: controller.signal,
          headers: {
            "User-Agent": this.userAgent,
            Accept: options.accept ?? "application/json,text/plain;q=0.9,*/*;q=0.8",
            "Accept-Encoding": "gzip, deflate, br",
            ...(options.headers ?? {}),
          },
        });
      } catch (cause) {
        clearTimeout(timer);
        const aborted = cause instanceof Error && cause.name === "AbortError";
        const kind: FetchErrorKind = aborted ? "timeout" : "network";
        lastError = new FetchError({
          kind,
          url,
          attempts: attempt,
          message: aborted ? `request timed out after ${timeoutMs}ms` : `fetch failed: ${String(cause)}`,
          cause,
        });
        if (attempt < policy.maxAttempts) {
          this.warn("http_retry", url, attempt, lastError);
          await this.sleep(this.backoffDelay(attempt));
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
      }

      const rawText = await response.text().catch((cause: unknown) => {
        throw new FetchError({
          kind: "parse",
          url,
          status: response.status,
          attempts: attempt,
          message: `failed to read response body: ${String(cause)}`,
          cause,
        });
      });
      const text =
        options.maxBytes !== undefined && rawText.length > options.maxBytes
          ? rawText.slice(0, options.maxBytes)
          : rawText;
      const elapsedMs = Date.now() - started;
      const kind = classifyStatus(response.status);

      if (kind === "ok") {
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = isSecretName(key) ? redactValue(value) : value;
        });
        return { status: response.status, ok: true, url: response.url || url, headers, text, elapsedMs };
      }

      lastError = new FetchError({
        kind,
        url,
        status: response.status,
        attempts: attempt,
        message: `HTTP ${response.status} for ${url}`,
      });

      if (kind === "http_4xx") {
        // Permanent: 404/401/403 will not fix themselves on retry.
        throw lastError;
      }
      if (attempt < policy.maxAttempts) {
        this.warn("http_retry", url, attempt, lastError, response.headers.get("retry-after"));
        const retryAfter = kind === "http_429" ? parseRetryAfter(response.headers.get("retry-after")) : undefined;
        await this.sleep(this.backoffDelay(attempt, retryAfter));
        continue;
      }
      throw lastError;
    }
    throw lastError ?? new FetchError({ kind: "network", url, attempts: 0, message: "unreachable" });
  }

  async getJson<T>(url: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.get(url, { ...options, accept: "application/json;q=0.9,*/*;q=0.8" });
    try {
      return JSON.parse(response.text) as T;
    } catch (cause) {
      throw new FetchError({
        kind: "parse",
        url,
        status: response.status,
        attempts: 1,
        message: `invalid JSON body (${response.text.length} bytes)`,
        cause,
      });
    }
  }

  /**
   * POST a JSON body and parse a JSON response.
   *
   * Deliberately does **not** inherit the GET retry policy: generation is not
   * idempotent, and retrying a timed-out completion burns GPU time and can
   * produce two different answers for one command. Callers that genuinely want
   * retries must pass an explicit policy.
   */
  async postJson<T>(url: string, body: unknown, options: RequestOptions = {}): Promise<T> {
    const policy = options.retry ?? { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 };
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const origin = originOf(url);
    let lastError: FetchError | undefined;

    for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
      const started = Date.now();
      await this.gate(origin);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: "POST",
          redirect: "follow",
          signal: controller.signal,
          headers: {
            "User-Agent": this.userAgent,
            "Content-Type": "application/json",
            Accept: options.accept ?? "application/json",
            "Accept-Encoding": "gzip, deflate, br",
            ...(options.headers ?? {}),
          },
          body: JSON.stringify(body),
        });
      } catch (cause) {
        const aborted = cause instanceof Error && cause.name === "AbortError";
        lastError = new FetchError({
          kind: aborted ? "timeout" : "network",
          url,
          attempts: attempt,
          message: aborted ? `request timed out after ${timeoutMs}ms` : `fetch failed: ${String(cause)}`,
          cause,
        });
        if (attempt < policy.maxAttempts) {
          await this.sleep(this.backoffDelay(attempt));
          continue;
        }
        throw lastError;
      } finally {
        clearTimeout(timer);
      }

      const rawText = await response.text().catch((cause: unknown) => {
        throw new FetchError({
          kind: "parse",
          url,
          status: response.status,
          attempts: attempt,
          message: `failed to read response body: ${String(cause)}`,
          cause,
        });
      });
      const text =
        options.maxBytes !== undefined && rawText.length > options.maxBytes
          ? rawText.slice(0, options.maxBytes)
          : rawText;
      const elapsedMs = Date.now() - started;
      const kind = classifyStatus(response.status);

      if (kind === "ok") {
        try {
          return JSON.parse(text) as T;
        } catch (cause) {
          throw new FetchError({
            kind: "parse",
            url,
            status: response.status,
            attempts: attempt,
            message: `invalid JSON body (${text.length} bytes, ${elapsedMs}ms)`,
            cause,
          });
        }
      }

      lastError = new FetchError({
        kind,
        url,
        status: response.status,
        attempts: attempt,
        message: `HTTP ${response.status} for ${url}`,
      });
      if (kind === "http_4xx") throw lastError;
      if (attempt < policy.maxAttempts) {
        const retryAfter = kind === "http_429" ? parseRetryAfter(response.headers.get("retry-after")) : undefined;
        await this.sleep(this.backoffDelay(attempt, retryAfter));
        continue;
      }
      throw lastError;
    }
    throw lastError ?? new FetchError({ kind: "network", url, attempts: 0, message: "unreachable" });
  }

  private warn(
    message: string,
    url: string,
    attempt: number,
    error: FetchError,
    retryAfter: string | null = null,
  ): void {
    this.onWarn?.(message, {
      url,
      attempt,
      kind: error.kind,
      status: error.status ?? null,
      retryAfter: retryAfter ?? null,
    });
  }
}

/** Convenience for callers that only need "is this a not-found / unsupported endpoint". */
export function isNotFound(error: unknown): boolean {
  return error instanceof FetchError && error.kind === "http_4xx" && error.status === 404;
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof FetchError && error.kind === "http_4xx" && (error.status === 401 || error.status === 403);
}

export function errorKind(error: unknown): string {
  if (error instanceof FetchError) return error.kind;
  if (error instanceof Error) return error.name;
  return "unknown";
}
