/**
 * Local LLM client — advisory narration only.
 *
 * Contract: `complete()` returns `string | null` and never throws. `null` means
 * "no narration available" and is a normal outcome, not an error. Every call
 * site must already have deterministic text to fall back to, so stopping the
 * model degrades the bot to exactly its pre-LLM behaviour.
 *
 * Guardrails enforced here rather than at each call site:
 *  - disabled master switch -> zero network calls
 *  - per-feature allowlist
 *  - circuit breaker (N consecutive failures opens it for a cooldown)
 *  - bounded concurrency and bounded queue depth, so a wedged model cannot
 *    stack 20s waits on every command
 *  - hard per-call timeout
 *  - `enable_thinking: false` always sent (the Qwen build spends its whole
 *    budget in `reasoning_content` and returns empty `content` otherwise)
 *  - output sanitised for Discord mentions, then length-clamped
 *
 * The endpoint is an OpenAI-compatible `llama-server` on loopback. Config
 * validation refuses a public base URL: prompts must never leave the machine.
 */

import type { HttpClient } from "../utils/http.ts";
import type { Logger } from "../utils/logger.ts";
import { sanitizeProse } from "../utils/format.ts";

export const LLM_FEATURES = [
  "status.brief",
  "security.digest",
  "security.explain",
  "repo.blurb",
  "quiz.explain",
  "bug.severity",
  "discovery.hint",
  "chat.mention",
] as const;

export type LlmFeature = (typeof LLM_FEATURES)[number];

export interface LlmRequest {
  feature: LlmFeature;
  system: string;
  user: string;
  maxTokens?: number | undefined;
  timeoutMs?: number | undefined;
  temperature?: number | undefined;
  /** Output clamp. Defaults to 600 characters. */
  maxChars?: number | undefined;
}

export interface LlmClientOptions {
  http: HttpClient;
  logger: Logger;
  enabled: boolean;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  maxTokens: number;
  concurrency: number;
  queueDepth: number;
  breakerThreshold: number;
  breakerCooldownMs: number;
  features: readonly string[];
  maxInputChars: number;
  nowMs?: (() => number) | undefined;
}

export type BreakerState = "closed" | "open" | "half-open" | "disabled";

export interface LlmStats {
  enabled: boolean;
  state: BreakerState;
  consecutiveFailures: number;
  lastError: string | null;
  lastLatencyMs: number | null;
  calls: number;
  failures: number;
  inFlight: number;
  queued: number;
  features: string[];
}

interface ChatChoice {
  message?: { content?: string | null; reasoning_content?: string | null };
  finish_reason?: string | null;
}

interface ChatResponse {
  choices?: ChatChoice[];
}

const MAX_SYSTEM_CHARS = 4_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

export class LlmClient {
  private readonly http: HttpClient;
  private readonly log: Logger;
  private readonly options: LlmClientOptions;
  private readonly nowMs: () => number;
  private readonly allowed: Set<string>;

  private consecutiveFailures = 0;
  private openUntilMs = 0;
  private halfOpenInFlight = false;
  private inFlight = 0;
  private readonly waiting: Array<() => void> = [];

  private calls = 0;
  private failures = 0;
  private lastError: string | null = null;
  private lastLatencyMs: number | null = null;

  constructor(options: LlmClientOptions) {
    this.options = options;
    this.http = options.http;
    this.log = options.logger.child({ component: "llm" });
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.allowed = new Set(options.features.map((f) => f.trim()).filter((f) => f.length > 0));
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  featureEnabled(feature: LlmFeature): boolean {
    return this.options.enabled && this.allowed.has(feature);
  }

  /** Ask the model for a short piece of prose. Always resolves; may be null. */
  async complete(request: LlmRequest): Promise<string | null> {
    if (!this.featureEnabled(request.feature)) return null;
    if (this.breakerOpen()) return null;

    const acquired = await this.acquire();
    if (!acquired) {
      this.log.warn("llm queue full; skipping narration", { feature: request.feature, queued: this.waiting.length });
      return null;
    }

    const started = this.nowMs();
    const timeoutMs = request.timeoutMs ?? this.options.timeoutMs;
    try {
      // Re-check after queueing, and reserve the single half-open probe slot.
      if (this.breakerOpen()) return null;
      if (this.openUntilMs !== 0) {
        if (this.halfOpenInFlight) return null;
        this.halfOpenInFlight = true;
      }

      const system = request.system.slice(0, MAX_SYSTEM_CHARS);
      const user = request.user.slice(0, this.options.maxInputChars);
      const body = {
        model: this.options.model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_tokens: request.maxTokens ?? this.options.maxTokens,
        temperature: request.temperature ?? 0.3,
        stream: false,
        // Mandatory for this model. Without it the answer lands in
        // `reasoning_content` and `content` is empty (measured on Tethys).
        chat_template_kwargs: { enable_thinking: false },
      };

      this.calls += 1;
      const response = await this.http.postJson<ChatResponse>(this.chatUrl(), body, {
        timeoutMs,
        maxBytes: MAX_RESPONSE_BYTES,
        accept: "application/json",
      });

      const choice = response.choices?.[0];
      const content = (choice?.message?.content ?? "").trim();
      if (content.length === 0) {
        const reasoning = (choice?.message?.reasoning_content ?? "").trim();
        this.recordFailure(
          reasoning.length > 0
            ? "empty content with reasoning_content (thinking not disabled?)"
            : "empty content",
          request.feature,
        );
        return null;
      }

      this.recordSuccess(this.nowMs() - started);
      const clean = sanitizeProse(content, request.maxChars ?? 600);
      if (clean.length < 2) return null;
      return clean;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.recordFailure(message, request.feature);
      return null;
    } finally {
      this.release();
    }
  }

  stats(): LlmStats {
    return {
      enabled: this.options.enabled,
      state: this.state(),
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      lastLatencyMs: this.lastLatencyMs,
      calls: this.calls,
      failures: this.failures,
      inFlight: this.inFlight,
      queued: this.waiting.length,
      features: [...this.allowed],
    };
  }

  state(): BreakerState {
    if (!this.options.enabled) return "disabled";
    if (this.openUntilMs === 0) return "closed";
    if (this.nowMs() < this.openUntilMs) return "open";
    return "half-open";
  }

  private chatUrl(): string {
    const base = this.options.baseUrl.replace(/\/+$/, "");
    return base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  }

  private breakerOpen(): boolean {
    if (!this.options.enabled) return true;
    if (this.openUntilMs === 0) return false;
    return this.nowMs() < this.openUntilMs;
  }

  private recordSuccess(latencyMs: number): void {
    this.consecutiveFailures = 0;
    this.openUntilMs = 0;
    this.halfOpenInFlight = false;
    this.lastLatencyMs = latencyMs;
    this.lastError = null;
  }

  private recordFailure(message: string, feature: LlmFeature): void {
    this.failures += 1;
    this.consecutiveFailures += 1;
    this.lastError = message;
    this.halfOpenInFlight = false;
    if (this.consecutiveFailures >= this.options.breakerThreshold) {
      this.openUntilMs = this.nowMs() + this.options.breakerCooldownMs;
      this.log.warn("llm breaker opened", {
        feature,
        failures: this.consecutiveFailures,
        cooldownMs: this.options.breakerCooldownMs,
        error: message,
      });
    } else {
      this.log.warn("llm call failed; falling back", { feature, error: message });
    }
  }

  /**
   * Bounded semaphore. Waiting callers inherit the slot from `release()` — the
   * count is never decremented and then re-incremented, which would let a caller
   * that arrives between those two steps oversubscribe the model. When the queue
   * is full the caller is rejected immediately instead of adding latency to a
   * command that already has a fallback.
   */
  private async acquire(): Promise<boolean> {
    if (this.inFlight < this.options.concurrency) {
      this.inFlight += 1;
      return true;
    }
    if (this.waiting.length >= this.options.queueDepth) return false;
    return new Promise<boolean>((resolve) => {
      this.waiting.push(() => resolve(true));
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) {
      // Transfer ownership of this slot; `inFlight` is unchanged.
      next();
      return;
    }
    this.inFlight = Math.max(0, this.inFlight - 1);
  }
}
