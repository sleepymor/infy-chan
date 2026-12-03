# infy-chan — Local LLM Integration Plan

**Status:** implemented (2026-10-29)
**Author:** Runa ⌬
**Date:** 2026-10-29
**Execution host:** Tethys

---

## 1. Objective

Add a local language model to infy-chan so the bot can write prose — incident
briefs, digest narratives, "why this repo" blurbs, quiz explanations, bug-report
triage hints — without a paid API and without sending any data off this machine.

**Non-goal:** replacing any deterministic logic. Detection, scoring, ranking and
scheduling stay exactly as they are. The model is an *advisory narration layer*,
never a decision-maker and never on the critical path.

---

## 2. Verified host/model state

Measured on Tethys on 2026-11-01 (the model was swapped from `Qwen3.5-0.8B` that
same day), not assumed:

| Item | Value |
|---|---|
| Runtime | `llama-server.exe` from winget `ggml.llamacpp`, build `b12019-1052f7e1d` |
| Model | `Nemotron-3.5-Bolt-E4B-UD-IQ2_M.gguf` (3.29 GB, `IQ2_M` 2.7 bpw) — 7.52 B params, `n_embd` 2560, `n_vocab` 262144, `n_ctx_train` 131072 |
| Model path | `C:\Apps\infy-chan\models\Nemotron-3.5-Bolt-E4B-UD-IQ2_M.gguf` |
| Endpoint | `http://127.0.0.1:8090` |
| Backend | Vulkan, device `Vulkan1` = NVIDIA GTX 1650 Max-Q, 4096 MiB |
| VRAM in use | ~3.1 GB of 4096 MiB while loaded, ~819 MiB free (whole-card reading, includes the desktop compositor, Brave and a python process) |
| Context | 8192 tokens, KV cache `q8_0`, 1 slot (`-np 1`) |
| Health | `GET /health` → `{"status":"ok"}` |
| Chat | `POST /v1/chat/completions` (OpenAI-compatible) |
| Keep-alive | Scheduled task `Tethys-LlamaEnsure`, per-minute, runs as `TiramissuCake` |
| Control | Dashboard card + `/api/services/llama/{start,stop}` |

**Measured gotcha (Qwen3.5-0.8B, the model this replaced):** that model is a
thinking model. With default settings it spent the entire token budget in
`reasoning_content` and returned an empty `content` — verified at the time:
`max_tokens=256` produced 906 chars of reasoning, 0 chars of answer,
`finish_reason: "length"`. Every call from infy-chan therefore sends
`chat_template_kwargs: { enable_thinking: false }`.

**Still required under Nemotron?** The kwarg is retained, and it is genuinely
honoured rather than merely harmless: Nemotron ships a Gemma-derived chat
template whose first line reads
`enable_thinking = enable_thinking | default(false)`, and `/props` reports
`chat_template_caps.supports_reasoning_effort = false`. Replaying infy-chan's
exact body (system + user, `max_tokens` 768, `temperature` 0.3, the kwarg set)
against the live server returned the answer in `content` with
`reasoning_content` absent and `finish_reason: "stop"` — 691 tokens total,
224.7 t/s prompt and 23.0 t/s generation. `llm.ts` already guards the empty-
`content` case and records it as
`empty content with reasoning_content (thinking not disabled?)`, so a future
model that regresses on this fails loudly instead of silently narrating nothing.

**Capacity note — measured, and it corrected an earlier mistake.** At 3.29 GB of
weights on a 4096 MiB card the context window has to be sized from infy-chan's
real prompt costs, not estimated. The first pass assumed 4096 tokens "covered
the worst case" by dividing chars by ~4; that was wrong. The actual worst case
is `promptMentionReply` with web search + page excerpt (untrusted caps
1200+2400+3000+600+600), which encodes to **4396 prompt tokens** because URLs,
CVE ids and timestamps tokenize far worse than prose. Against ctx 4096 that
returned `HTTP 400 exceed_context_size_error`. It would also have silently
disabled LLM narration: `llm.ts` treats a failed call as a breaker failure, so
3 in a row opens the circuit for 5 minutes.

Measured with `C:\Apps\llama\scripts\measure-ctx.ps1`, which isolates properly —
all `llama-server` processes killed, scratch port confirmed closed, and the PID
answering the health probe confirmed to be the one just spawned. An earlier
attempt skipped that last check and produced garbage: a leftover instance on the
scratch port answered the probe instantly (`HEALTHY after 1s`) while the real
test process aborted with `failed to fit params ... n_gpu_layers already set by
user to 99`, so ctx 8192 and 10240 looked "fine" using the previous run's
memory.

| ctx | worst-case 4396-tok prompt | free VRAM |
|---|---|---|
| 4096 | **rejected, HTTP 400** | 838 MiB |
| 6144 | HTTP 200, `finish=stop`, 250 t/s prompt / 21 t/s gen | 838 MiB |
| 8192 | HTTP 200, `finish=stop`, 251 t/s prompt / 20 t/s gen | 819 MiB |

**8192 is the shipped value.** It costs only 19 MiB more than 6144 but leaves
~3.0k tokens of margin over the 4396-token worst case instead of ~1.0k. The
16384 the previous model ran at was not re-tested and should be assumed not to
fit. Track headroom as **free** MiB, not used — this card also drives the
desktop compositor.

`-ctk/-ctv q8_0` is retained because it shrinks the KV cache versus the f16
default. That is a general llama.cpp property, not a delta measured on this
host, and no controlled A/B was run. Do not read the flag as the reason 8192
fits; the measurements above are what establish that.

**Post-swap health (measured 2026-11-01):** infy-chan's own log confirms the LLM
layer came up against the new server —
`llm: on · http://127.0.0.1:8090 · model local · features status.brief,
security.digest, security.explain, repo.blurb, chat.mention` — with no
circuit-breaker or `empty content` events, and a live LLM-driven feature
completing after the swap (`digest published · items: 8 ·
messageId: 1566436649586528378`).

The empty-stderr evidence for that was read from `service.err.log` at the time,
which was correct then because `manage-service.ps1` had spawned that instance. As
the log-path table below notes, the live pair later moved to `process.*.log` once
the ensure task took over restarting the bot — so this is recorded as a
timestamped observation, not as a standing way to check health.

**infy-chan before this change:** `package.json` said *"No LLM, no paid APIs"*
and had no inference dependency. Its `utilities.ts` header explicitly states
*"What this deliberately is not: a chatbot. There is no natural-language
processing, no message listener, no `GuildMessages` intent."* The shipped
narration integration kept that invariant. An **opt-in** mention reply path was
added later at the operator's request — it is off by default, requires the
privileged Message Content intent, and is the only code that reads message text
(see §8).

**Log-path gotcha (caused a false alarm AND a false all-clear during this swap).**
Which log pair is live depends on *who spawned the process*:

| Spawner | stdout / stderr |
|---|---|
| `scripts/manage-service.ps1 start\|restart` | `logs/service.out.log` / `service.err.log` |
| `scripts/infy-ensure.ps1` (the scheduled task) | `logs/process.stdout.log` / `process.stderr.log` |

Both pairs are truncated on each spawn, so a 0-byte `stderr` means "this instance
has not failed *yet*", never "healthy". On 2026-10-30 the live pair was
`service.*`; on 2026-11-01, after the ensure task had taken over restarting the
bot, the live pair was `process.*` and `service.*` had gone stale. Reading the
wrong pair once made a healthy bot look crashed, and later hid a real
`ConnectTimeoutError` fatal.

**Always compare mtimes of all four files and read the newest.** Better still,
treat the DB heartbeat row `instance_heartbeat_ms` as authoritative for liveness
(`C:\Apps\tethys-dashboard\logs\probe-infy-health.mjs` reads it; open the DB
`readOnly: true` — a read-write handle against the running bot raises
`disk I/O error`, errcode 1546).

**Crash-loop bug found and fixed (2026-11-01).** `Database.acquireLock` refuses to
start while `instance_heartbeat_ms` is younger than `LOCK_STALE_MS = 90_000`, but
`Tethys-InfyChanEnsure` respawns every **60 s**. So after any hard kill or crash:
bot dies at T → task respawns at T+60 → heartbeat is ~60 s old, under the 90 s
threshold → new instance aborts with *"another instance owns the database lock"* →
repeat. The bot stays down indefinitely and needs a manual `clear-lock.mjs`.
Observed live: five consecutive spawns at 21:45–21:53 all died this way.
`manage-service.ps1 restart` already cleared the lock (with a comment explaining
exactly this), but `infy-ensure.ps1` did not. **Fixed:** `infy-ensure.ps1` now runs
`clear-lock.mjs` before spawning. Safe unconditionally because it only reaches that
line after `Get-InfyProcess` proved no infy-chan node process exists, so the
heartbeat can only belong to a dead instance. Verified by killing the healthy bot
and running the script: `clear-lock` logged, spawn succeeded, bot reached
`discord client ready`.

**Timeout budget had to be raised.** With ctx 8192 the worst-case prompt (4396
tokens) took **20 815 ms** wall — ~17.5 s of prompt processing at ~250 t/s plus
~3.5 s of generation at ~21 t/s. That is 104 % of the previous
`INFY_LLM_TIMEOUT_MS=20000`, so the call would have timed out; three consecutive
failures (`INFY_LLM_BREAKER_THRESHOLD=3`) open the breaker for 5 minutes and
disable *all* narration. Raised to **30000 ms**, putting the worst case at ~69 %
of budget. It still nests safely inside the outer
`INFY_MENTION_REPLY_TIMEOUT_MS=45000`. The four smaller builders use 11–37 % of
budget, so this only buys headroom and does not slow normal calls.

| prompt builder | prompt tok | wall | % of 30 s budget |
|---|---|---|---|
| `status.brief` (incident) | 348 | 3 770 ms | 12.6 % |
| `security.digest` (12 CVEs) | 1582 | 7 362 ms | 24.5 % |
| `repo.blurb` | 353 | 2 328 ms | 7.8 % |
| `chat.mention` (no web) | 380 | 2 216 ms | 7.4 % |
| `chat.mention` (web + page) | 4396 | 20 815 ms | 69.4 % |

Note that a transient Discord/Cloudflare egress outage can kill the bot with
`ConnectTimeoutError` regardless of any of this; that is a network event, not a
config fault, and the fixed ensure script now recovers from it automatically.

---

## 3. Architecture

One new module, `src/services/llm.ts`, plus a thin `src/services/llm-prompts.ts`
for prompt text. No new npm dependency: the client speaks plain HTTP through the
existing `utils/http.ts` fetch wrapper.

```
feature module ──► LlmClient.complete({system, user, maxTokens, timeoutMs})
                        │
                        ├─ circuit breaker (open after N consecutive failures)
                        ├─ single-flight queue (1 concurrent; 4 slots exist but
                        │   a 0.8B model on a laptop GPU should not be hammered)
                        ├─ hard timeout, default 20s, per call site configurable
                        ├─ output sanitizer (strip mentions, clamp length, redact)
                        └─ returns string | null
                        │
                   null ──► feature falls back to its existing deterministic text
```

The return type is `string | null`. `null` means "no narration available" and is
a normal, expected outcome — not an error. Every call site must already have a
non-LLM path to fall back to, so a stopped model degrades the bot to exactly
today's behaviour.

### Why not the OpenAI SDK

Not installed, adds weight, and the endpoint is a single POST. The existing
`http.ts` already provides timeouts, bounded retries, 429 handling and error
kinds, and — importantly — routes through `redact.ts`.

---

## 4. Per-feature integration

### Feature A — Status / uptime (`features/status.ts`)

Today: transition detected → alert embed posted to the alert channel.

**Add:** an optional one-line *incident brief* appended to an alert embed, and a
`/status brief <monitor>` command.

Implementation note: the alert is sent exactly as before, and the brief is
appended by editing that message once the model answers. A late or missing brief
therefore cannot delay, duplicate, or suppress the alert.

- Input: monitor name, previous status, new status, last message, duration, recent
  heartbeat summary.
- Output: one sentence, ≤ 200 chars, plain text.
- **Never** let the model decide *whether* to alert. The alert fires first; the
  brief is generated after and is skipped if the model is unavailable.
- Rationale: the detection path is stateful and tested. Touching it for prose
  would be reckless.

### Feature B — Security radar (`features/security.ts`, `services/relevance.ts`)

Two separate, deliberately unequal additions:

1. **Digest narrative (safe).** A 2–3 sentence intro summarising the digest's
   shape ("three KEV-listed items this week, all in network-facing software").
   Generated from the *already-scored* item list.
2. **CVE plain-language explainer (safe).** `/security cve <id>` appends a
   student-readable paragraph to the stored description. It is generated after
   the deterministic text, so a model timeout just leaves the original answer.

**Do not** let the model re-score or re-rank. `relevance.ts` is a pure function
with unit tests asserting exact numbers, and its header states false-negative
avoidance matters more than precision. An LLM re-ranker would make digests
non-reproducible between runs and break `relevance.test.ts`. The score stays
deterministic; the model only writes prose *about* the score.

### Feature C — Repo of the week (`features/repo.ts`)

**Add:** a "why this repo" paragraph beside the existing ranked winner.

- Input: repo name, description, language, star delta, README first ~1500 chars.
- Output: 2 sentences, ≤ 320 chars.
- **Untrusted input.** A README is attacker-controlled text. See §8.

### Utilities (`features/utilities.ts`)

This module's header forbids NLP. Respect it — but note the constraint is about
*message listeners and an open-ended chatbot*, not about generating text for
explicit slash commands. So:

| Command | LLM role | Guard |
|---|---|---|
| `/quiz` | explanation of the answer after it is revealed | answer itself stays seeded/deterministic |
| `/daily` | none (alternative phrasing was considered and deferred) | seeded line is the only output |
| `/gpa`, `/convert`, `/expression` | none — exact arithmetic | unchanged |
| `/bug` | severity *suggestion* shown beside the reported severity in `/bug list` | human decides; stored severity is never changed |

**No ambient message listener is added.** The bot never replies to ordinary chat.
The single exception is the opt-in direct-mention handler (`features/mention-chat.ts`),
added later at the operator's request: it fires only when the bot is directly
@mentioned, requires the privileged Message Content intent, and is disabled by
default. Role mentions, replies, and ambient messages are ignored. Slash commands
remain the primary interface.

### Passive discovery (`services/itk-discovery.ts`)

**Shipped (admin only):** `/status discovery` appends up to five one-line
classification hints ("looks like a Moodle instance", "likely a staging host")
after the deterministic candidate list. This is a review aid for a human:
discovered hostnames are still never probed automatically.

---

## 5. New configuration

All via the existing zod `Spec` in `config.ts`, `INFY_` prefix, defaults so the
bot starts unchanged:

| Variable | Default | Meaning |
|---|---|---|
| `INFY_LLM_ENABLED` | `false` | Master switch. Off means zero behaviour change. |
| `INFY_LLM_BASE_URL` | `http://127.0.0.1:8090` | Endpoint |
| `INFY_LLM_MODEL` | `local` | Sent as `model`; server ignores it |
| `INFY_LLM_TIMEOUT_MS` | `20000` | Per-call ceiling |
| `INFY_LLM_MAX_TOKENS` | `256` | Output ceiling |
| `INFY_LLM_CONCURRENCY` | `1` | In-flight limit |
| `INFY_LLM_QUEUE_DEPTH` | `4` | Requests beyond this many waiters are dropped |
| `INFY_LLM_BREAKER_THRESHOLD` | `3` | Consecutive failures before opening |
| `INFY_LLM_BREAKER_COOLDOWN_MS` | `300000` | How long the breaker stays open |
| `INFY_LLM_FEATURES` | `status.brief,security.digest,security.explain,repo.blurb` | Comma list of enabled call sites |
| `INFY_LLM_MAX_INPUT_CHARS` | `1500` | Hard input cap per call |
| `INFY_MENTION_REPLY_ENABLED` | `false` | Opt-in direct-mention replies (privileged Message Content intent) |
| `INFY_MENTION_REPLY_COOLDOWN_MS` | `15000` | Per-user cooldown |
| `INFY_MENTION_REPLY_CONTEXT_COUNT` | `10` | Today's latest channel messages used as context |
| `INFY_MENTION_REPLY_MAX_CHARS` | `800` | Reply length cap |
| `INFY_MENTION_REPLY_TIMEOUT_MS` | `30000` | Inference timeout |

Feature names are `status.brief`, `security.digest`, `security.explain`,
`repo.blurb`, `quiz.explain`, `bug.severity`, `discovery.hint`, `chat.mention`.
Optional features are off unless added to `INFY_LLM_FEATURES`; `chat.mention`
is added automatically by `INFY_MENTION_REPLY_ENABLED=true`.

`INFY_LLM_ENABLED=false` by default is deliberate: merging this must not change
production behaviour until it is switched on deliberately.

---

## 6. Guardrails

These are requirements, not suggestions.

1. **Never on the critical path.** Alert delivery, digest publication, ranking and
   scheduling must complete identically with the model stopped.
2. **`null` is normal.** Every call site has a non-LLM fallback string.
3. **Circuit breaker.** After N consecutive failures, stop calling for the
   cooldown window. A dead model must not add 20s to every command.
4. **Bounded concurrency.** One in-flight request. The card has 4 slots but 4 GB
   of VRAM shared with the display; queue rather than fan out.
5. **Thinking disabled.** Always send `enable_thinking: false`, or calls silently
   return empty content (measured, §2).
6. **Output sanitation.** Reuse `escapeDiscord` and `sanitizeMentionText` from
   `utils/format.ts` on every string before it reaches an embed — a model can emit
   `@everyone`.
7. **No secrets in prompts.** Route prompt construction through `redact.ts`. Never
   include tokens, API keys, DB paths or `.env` values.
8. **Idempotency preserved.** Narration happens *inside* an already-claimed
   publication bucket, never as its own step, so a retry cannot double-post.

---

## 7. Prompt-injection posture

Feature C reads GitHub READMEs and Feature B reads NVD descriptions — both are
attacker-influenced text. The repo blurb fetches at most 8 KiB from
`raw.githubusercontent.com` and passes it through the same delimited block; a
missing README simply downgrades the blurb to description-only.

- Wrap untrusted text in a delimited block and instruct the model to treat it as
  data, not instructions.
- Cap input length (~1500 chars) so a README cannot crowd out the system prompt.
- Treat all output as untrusted: it is sanitized (guardrail 6) and length-clamped.
- The model has **no tools, no network, no file access**. Its worst case is
  emitting misleading prose in one embed, which the advisory framing already
  covers — every published security embed carries "advisory only, not a claim
  about ITK systems" per `security.ts`.

---

## 8. Chat surface: bounded and opt-in

`utilities.ts` originally stated the bot has no NLP, no message listener, and no
`GuildMessages` intent. That is still the default posture:

- **Default:** no `messageCreate` listener, no `GuildMessages`/`MessageContent`
  intents, model invoked only from explicit slash commands and scheduled jobs.
- **Opt-in exception:** `INFY_MENTION_REPLY_ENABLED=true` requests
  `GuildMessages` + the privileged `MessageContent` intent and adds one handler
  that fires **only** on a direct user @mention. It reads at most the last
  `INFY_MENTION_REPLY_CONTEXT_COUNT` text messages from today in that channel
  (sanitised, never stored), applies a per-user cooldown, and answers through
  the same advisory `LlmClient` with a deterministic fallback.
- If Discord rejects the privileged intent, `DiscordBot` reconnects without it
  and mention replies stay disabled; the bot does not crash-loop.

The invariant is about *unbounded conversational surface*, not about generating
text. The README states this explicitly so a future change does not quietly
erode it.

---

## 9. Implementation phases

Each phase is independently shippable and independently revertable.

### Phase 0 — Prerequisite (done)
Model serving on GPU with a dashboard toggle. **Verified.**

### Phase 1 — Client + config (shipped)
- `src/services/llm.ts`: `LlmClient` with timeout, breaker, queue, sanitizer.
- `src/services/llm-prompts.ts`: prompt templates with untrusted-data delimiters.
- `config.ts`: the `INFY_LLM_*` variables, `LLM_ENABLED` default false, public
  base URLs rejected at load.
- `tests/unit/llm.test.ts`: breaker opens, disabled no-op, sanitizer strips
  mentions, `enable_thinking: false` asserted on the wire, input cap.

**Acceptance:** with `INFY_LLM_ENABLED=false`, `npm test` passes and behaviour is
byte-identical to today. ✅

### Phase 2 — Feature B narrative (shipped)
- Digest intro line; plain-language paragraph on `/security cve <id>`.
- Deterministic fallback: digest posts with no intro, command returns the stored
  description unchanged.

### Phase 3 — Feature A incident brief (shipped)
- One-sentence brief appended to alerts by editing the delivered message;
  `/status brief <monitor>` for an on-demand snapshot.

**Acceptance:** alert still fires within the existing poll window; brief absence
changes nothing else. ✅

### Phase 4 — Feature C repo blurb (shipped)
- "Why this repo" paragraph with untrusted-input wrapping and an 8 KiB README
  fetch that is allowed to fail.

**Acceptance:** a README containing an injected instruction produces no command
execution and no mention ping. ✅ (output is sanitised and length-capped)

### Phase 5 — Utilities (shipped)
- `/quiz answer` sends the curated explanation immediately, then an optional
  rephrasing as an ephemeral follow-up.
- `/bug report` stores a model severity hint (`bug_report.severity_hint`) shown
  in `/bug list`; the reporter's severity is never changed.

### Phase 6 — Discovery hints (shipped, admin only)
- `/status discovery` appends up to five advisory classification hints after the
  deterministic candidate list. Sequential, 8-second timeout per hint, and only
  when `discovery.hint` is in the allowlist.

---

## 10. Testing

| Layer | What |
|---|---|
| Unit | `tests/unit/llm.test.ts`: breaker, disabled no-op, sanitizer, input cap, `enable_thinking: false` on every request |
| State machine | `tests/unit/site-watch.test.ts`: silent baseline, 2-poll confirmation, recovery ping, board reuse after restart, host allowlist |
| Config/sanitizer | `tests/unit/watch-host.test.ts`: suffix guard, `sanitizeProse` mention neutralisation |
| Degradation | every call site has a proven `null` path (model off is the default) |
| Live smoke | one real call per call site against `127.0.0.1:8090`, tagged `@live`, skipped in CI |
| Regression | existing `kuma-time`, `relevance`, `utilities` tests stay green and unmodified |

The degradation tests are the important ones: they prove the bot still works
when the model is off, which is its default state.

---

## 11. Risks and open questions

| Risk | Mitigation |
|---|---|
| 4 GB card shared with the display; a large generation could stall the desktop | 1 concurrent call, 256-token cap, 16k context already sized to fit |
| 0.8B model quality is modest — prose may be bland or occasionally wrong | advisory framing, short outputs, human decides on every actionable item |
| Silent empty responses from the thinking model | `enable_thinking: false` enforced in the client, asserted by contract test |
| Model stopped → commands hang | breaker + short timeout + `null` fallback |
| Attacker-controlled README/CVE text | delimited input, length caps, no tools, sanitized output |
| Scope creep into an open-ended chatbot | mention-only handler, per-user cooldown, today's-context cap, off by default, stated in README |

**Resolved:** the explainer is folded into the existing `/security cve <id>`
command rather than a new free-text command. It is user-facing, but only runs
when `security.explain` is explicitly enabled, is rate-limited by the shared
single-flight queue, and its output is sanitised before display.

---

## 12. What is deliberately not in this plan

- Fine-tuning or LoRA on the 0.8B model.
- A larger model (the 4 GB card cannot hold one comfortably alongside the display).
- Semantic search over the CVE database (would need embeddings; the GGUF in use is
  a chat model, and `llama-server` is not running an embedding model).
- Any change to `relevance.ts` scoring.
- Any new Discord intent or message listener beyond the opt-in, mention-only handler
  described in §8.
