import { test } from "node:test";
import assert from "node:assert/strict";

import { HttpClient } from "../../src/utils/http.ts";
import { LlmClient } from "../../src/services/llm.ts";
import { Logger } from "../../src/utils/logger.ts";

const logger = new Logger({ level: "error" });

function clientWith(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  overrides: Partial<ConstructorParameters<typeof LlmClient>[0]> = {},
): LlmClient {
  const http = new HttpClient({ userAgent: "infy-chan-test", fetchImpl: fetchImpl as unknown as typeof fetch });
  return new LlmClient({
    http,
    logger,
    enabled: true,
    baseUrl: "http://127.0.0.1:8090",
    model: "test-model",
    timeoutMs: 2_000,
    maxTokens: 64,
    concurrency: 1,
    queueDepth: 1,
    breakerThreshold: 2,
    breakerCooldownMs: 60_000,
    features: ["status.brief"],
    maxInputChars: 500,
    ...overrides,
  });
}

test("LlmClient: sends enable_thinking=false and sanitises the answer", async () => {
  let capturedUrl = "";
  let capturedBody: Record<string, unknown> | null = null;
  const client = clientWith(async (url, init) => {
    capturedUrl = url;
    capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "  Hello @everyone <@123>  ", reasoning_content: null } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  });

  const out = await client.complete({ feature: "status.brief", system: "s", user: "u" });
  assert.ok(out);
  assert.equal(capturedUrl, "http://127.0.0.1:8090/v1/chat/completions");
  assert.deepEqual(capturedBody?.chat_template_kwargs, { enable_thinking: false });
  assert.equal(capturedBody?.model, "test-model");
  assert.ok(out.includes("@\u200beveryone"), out);
  assert.ok(out.includes("<\u200b@123>"), out);
  assert.equal(client.stats().calls, 1);
  assert.equal(client.stats().failures, 0);
});

test("LlmClient: a disabled client never touches the network", async () => {
  let calls = 0;
  const client = clientWith(
    async () => {
      calls += 1;
      return new Response("{}", { status: 200 });
    },
    { enabled: false },
  );
  assert.equal(await client.complete({ feature: "status.brief", system: "s", user: "u" }), null);
  assert.equal(calls, 0);
  assert.equal(client.state(), "disabled");
});

test("LlmClient: features outside the allowlist are silently skipped", async () => {
  let calls = 0;
  const client = clientWith(async () => {
    calls += 1;
    return new Response("{}", { status: 200 });
  });
  assert.equal(await client.complete({ feature: "security.digest", system: "s", user: "u" }), null);
  assert.equal(calls, 0);
});

test("LlmClient: empty content (thinking leaked into reasoning_content) fails closed and opens the breaker", async () => {
  let calls = 0;
  const client = clientWith(async () => {
    calls += 1;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "", reasoning_content: "long chain of thought" } }] }),
      { status: 200 },
    );
  });

  assert.equal(await client.complete({ feature: "status.brief", system: "s", user: "u" }), null);
  assert.equal(client.state(), "closed"); // one failure, threshold is two
  assert.match(client.stats().lastError ?? "", /reasoning_content/);

  assert.equal(await client.complete({ feature: "status.brief", system: "s", user: "u" }), null);
  assert.equal(client.state(), "open");
  assert.equal(calls, 2);

  // Open breaker: no further network calls until the cooldown elapses.
  assert.equal(await client.complete({ feature: "status.brief", system: "s", user: "u" }), null);
  assert.equal(calls, 2);
});

test("LlmClient: bounds concurrency and drops requests beyond the queue", async () => {
  const releases: Array<() => void> = [];
  let calls = 0;
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const client = clientWith(
    async () => {
      calls += 1;
      await new Promise<void>((resolve) => releases.push(resolve));
      return new Response(JSON.stringify({ choices: [{ message: { content: "answer" } }] }), { status: 200 });
    },
    { concurrency: 1, queueDepth: 1 },
  );

  const first = client.complete({ feature: "status.brief", system: "s", user: "u" });
  await flush();
  const second = client.complete({ feature: "status.brief", system: "s", user: "u" });
  const third = client.complete({ feature: "status.brief", system: "s", user: "u" });
  assert.equal(await third, null, "queue overflow resolves immediately with no narration");
  assert.equal(client.stats().queued, 1);

  releases.shift()?.();
  await flush();
  releases.shift()?.();
  assert.equal(await first, "answer");
  assert.equal(await second, "answer");
  assert.equal(calls, 2);
  assert.equal(client.stats().inFlight, 0);
});

test("LlmClient: a transport error resolves to null instead of throwing", async () => {
  const client = clientWith(async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:8090");
  });
  assert.equal(await client.complete({ feature: "status.brief", system: "s", user: "u" }), null);
  assert.equal(client.stats().failures, 1);
  assert.match(client.stats().lastError ?? "", /ECONNREFUSED/);
});

test("LlmClient: input is capped before it leaves the process", async () => {
  let captured: { messages?: Array<{ content?: string }> } = {};
  const client = clientWith(async (_url, init) => {
    captured = JSON.parse(String(init.body)) as typeof captured;
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
  });
  await client.complete({ feature: "status.brief", system: "s", user: "x".repeat(5_000) });
  const user = captured.messages?.[1]?.content ?? "";
  assert.equal(user.length, 500);
});
