# Infy-chan ⌬

Informatics Community Discord Bot for Tethys / ITK.
Self-hosted, lightweight, deterministic, test-driven. No message sniffing by default, no paid APIs.

The optional local LLM is **advisory narration only**: it runs on loopback, is off by
default, and every call site has deterministic text to fall back to. It can never
change a status, an alert, or a command result. Message text is read only by the
opt-in mention-reply feature (`INFY_MENTION_REPLY_ENABLED=true`), which answers when
the bot is directly @mentioned and never replies to ambient chat.

## Persona

Infy-chan is the cheerful, tech-savvy kouhai of the ITK Informatics community.
Motto: **"Let's debug today and grow together!"** She is friendly and a little
mischievous, but accuracy always beats entertainment — she never invents uptime,
CVE details, repo metrics, or sources, and never claims ITK is compromised without
evidence. The full specification lives in [`docs/PERSONA.md`](docs/PERSONA.md);
the compact prompt constants live in `src/data/persona.ts`.

## Architecture & Features

- **Feature A — Service Monitoring:** Integrated with Uptime Kuma via direct read-only SQLite inspection (`kuma.db`) or published status page API. Supports transition confirmation, deduped alerts, at-least-once delivery, and passive ITK discovery.
- **Feature B — Security Radar:** Periodically ingests NVD CVE 2.0 feeds and the CISA Known Exploited Vulnerabilities (KEV) catalog. Uses deterministic relevance scoring, auto-adapting time windows, and keyless fallback.
- **Feature C — GitHub Repo of the Week:** Isolated HTML scraping of GitHub Trending + scoring algorithm with anti-repeat cooldowns and community suggestion workflows.
- **Feature E — ITK Live Watch:** Independent HTTP probes of `itk.ac.id` and its allowlisted subdomains, with one edited status board, confirmed transitions, and recovery announcements. Hosts already covered by Uptime Kuma are deduplicated automatically.
- **Personality & Utilities:** Weighted GPA calculation (4.0 scale), unit conversion (data, length, temperature, etc.), curated informatics trivia (`/quiz`), daily engineering wisdom (`/daily`), and persistent bug reporting (`/bug`).
- **Mention replies (opt-in):** Directly @mention the bot and it answers through the local LLM, using today's latest messages in that channel as context. Shows a typing indicator while it thinks. Requires the privileged Message Content intent; disabled by default.
- **Web search (opt-in):** For current-info questions (“latest Rust release”, “any news about X”) or explicit `search:` / `cari:` / `?web` triggers, Infy-chan searches DuckDuckGo through the local Crawl API, fetches at most one result page, and asks the model to answer with citations. Search failure produces an honest refusal, never a guessed “current” fact. Disabled by default.
- **RAG (opt-in):** Crawl and index pages through Crawl API into a local SQLite FTS5 index (`rag add <url>`). Mention answers first check the index, so previously crawled pages are reused without re-crawling. Retrieval is BM25 keyword search over chunked page text — no embedding model, no extra dependency.
- **Voice + TTS (opt-in):** `/voice join` makes Infy-chan join a voice channel; `/voice say` speaks typed text, and mention replies can be spoken while connected. Edge TTS provides Indonesian and English neural voices; local Windows SAPI is the offline fallback. The bot leaves after an idle timeout. Disabled by default.
- **Runtime channel routing:** `/settings channel` moves any stream (alerts, security, repo, announcement, ITK) without a restart. `.env` stays the deployment default.

## Installation & Requirements

- Node.js >= 24.0.0 (Native TypeScript ESM support and `node:sqlite`).
- Discord Bot credentials with `bot` and `applications.commands` scopes.
- Python 3.10+ with `edge-tts` for the natural Indonesian/English voice (optional; `sapi` works offline on Windows). The voice join/playback dependencies and `ffmpeg-static` are installed by `npm install`.

```powershell
cd C:\Apps\infy-chan
npm install
python -m pip install edge-tts
npm run build
npm test
```

## Configuration (`.env`)

Copy `.env.example` to `.env` and fill in:
- `INFY_DISCORD_TOKEN`: Bot token.
- `INFY_DISCORD_APPLICATION_ID`: Application client ID.
- `INFY_DISCORD_GUILD_ID`: Primary guild ID for immediate slash command registration.
- `INFY_DISCORD_GUILD_IDS`: Additional guild IDs (comma-separated); commands and mention replies work in every configured server.
- `INFY_ALERT_CHANNEL_ID`: Destination for outage & recovery alerts.
- `INFY_SECURITY_CHANNEL_ID`: Destination for security radar digests.
- `INFY_REPO_CHANNEL_ID`: Destination for repo of the week announcements.
- `INFY_ANNOUNCEMENT_CHANNEL_ID`: Announcements, `/daily`, and the ITK live board (falls back to `INFY_ALERT_CHANNEL_ID` when unset).
- `INFY_OUTAGE_ROLE_ID`: Role pinged on service outages (no `@everyone`; the guild id is rejected because Discord uses it as the `@everyone` role id).
- `INFY_ANNOUNCE_EVERYONE`: Opt-in `@everyone` for ITK **recovery** posts only (default `false`; otherwise the outage role is pinged).
- `INFY_ADMIN_USER_IDS`: Comma-separated Discord user IDs allowed to run admin commands.
- `INFY_KUMA_DB_PATH`: Path to Uptime Kuma's `kuma.db` (Default: `C:\Apps\uptime-kuma\data\kuma.db`).
- `INFY_STATUS_ANNOUNCE_ALLOWLIST`: Comma-separated Kuma monitor names/ids allowed to post alerts (empty = all). Set this to public/community services only so private monitors stay off the announcement channel.
- `INFY_ITK_WATCH_HOSTS`: Probe list (default `itk.ac.id,kuliah.itk.ac.id,gerbang.itk.ac.id`).
- `INFY_ITK_WATCH_ALLOW_SUFFIXES`: Hostname suffixes that may be probed (default `itk.ac.id,itk.id`).
- `INFY_ITK_WATCH_ENABLED`: Turn active probing on/off (default `true`).
- `INFY_ITK_WATCH_INTERVAL_MS`: Probe cadence (default `300000`, i.e. 5 minutes).
- `INFY_ITK_WATCH_SUPPRESS_KUMA_DUPS`: Skip transition posts for hosts Kuma already watches (default `true`).
- `INFY_LLM_ENABLED` / `INFY_LLM_BASE_URL` / `INFY_LLM_MODEL`: Local OpenAI-compatible narration (off by default; loopback only).
- `INFY_LLM_FEATURES`: Comma-separated narration allowlist (`status.brief`, `security.digest`, `security.explain`, `repo.blurb`, `quiz.explain`, `bug.severity`, `discovery.hint`, `chat.mention`).
- `INFY_MENTION_REPLY_ENABLED`: Answer when directly @mentioned or when someone replies to one of Infy-chan's messages (default `false`; requires the Message Content intent).
- `INFY_MENTION_REPLY_CONTEXT_COUNT`: Today's latest channel messages used as context (default `10`).
- `INFY_MENTION_REPLY_COOLDOWN_MS`: Per-user cooldown between replies (default `15000`).
- `INFY_MENTION_REPLY_STYLE`: `neutral` or `mesugaki` (cheeky, playful kouhai; SFW and accuracy-first; default `neutral`).
- `INFY_WEB_SEARCH_ENABLED`: Enable DuckDuckGo research through Crawl API (default `false`).
- `INFY_WEB_SEARCH_AUTO`: Auto-detect current-info questions (default `true`); `false` leaves only explicit triggers and URLs.
- `INFY_WEB_SEARCH_MODEL_INITIATED`: Allow the model to request a search with a `SEARCH: <query>` marker (default `true`).
- `INFY_CRAWL_API_URL`: Loopback/private Crawl API base URL (default `http://127.0.0.1:3000`; public hosts are rejected).
- `INFY_CRAWL_API_TIMEOUT_MS`: Per-request search/scrape timeout (default `20000`).
- `INFY_WEB_SEARCH_MAX_RESULTS`, `INFY_WEB_SEARCH_FETCH_PAGES`, `INFY_WEB_SEARCH_MAX_PAGE_CHARS`: Evidence bounds.
- `INFY_WEB_SEARCH_CACHE_TTL_MS`: Cache identical searches (default `300000`; `0` disables).
- `INFY_RAG_ENABLED`: Enable RAG (crawl + SQLite FTS5 index for mention answers) (default `false`; requires `INFY_WEB_SEARCH_ENABLED=true`).
- `INFY_RAG_CHUNK_CHARS`: Max characters per indexed chunk (default `800`).
- `INFY_RAG_CHUNK_OVERLAP`: Character overlap between adjacent chunks (default `80`).
- `INFY_RAG_MAX_CHUNKS`: Max chunks returned per RAG search (default `5`).
- `INFY_RAG_MAX_CONTEXT_CHARS`: Max total context characters sent to the model (default `3000`).
- `INFY_VOICE_ENABLED`: Enable voice join + TTS (default `false`; bot needs `Connect` and `Speak`).
- `INFY_VOICE_TTS_PROVIDER`: `auto` (Edge, then SAPI), `edge`, or `sapi` (default `auto`).
- `INFY_VOICE_TTS_VOICE_ID` / `INFY_VOICE_TTS_VOICE_EN`: Edge neural voices (defaults `id-ID-GadisNeural` and `en-US-AriaNeural`).
- `INFY_VOICE_TTS_SAPI_VOICE`: Windows SAPI fallback voice (default `Microsoft Zira Desktop`).
- `INFY_VOICE_TTS_MAX_CHARS`: Spoken reply cap, cut at a sentence boundary (default `500`).
- `INFY_VOICE_TTS_PITCH_HZ` / `INFY_VOICE_TTS_RATE_PERCENT`: Edge voice shaping. Positive pitch is higher/younger; positive rate is faster. SAPI uses rate only. Defaults `0` / `0`; try `+25` / `+8` for a brighter anime-ish tone.
- `INFY_VOICE_IDLE_DISCONNECT_MS`: Leave an empty/idle voice channel after this long (default `300000`; `0` disables).
- `INFY_VOICE_SPEAK_MENTIONS`: Speak mention replies while connected to voice (default `false`).
- `INFY_VOICE_RVC_ENABLED`: Re-voice Edge/SAPI audio through an optional RVC model (default `false`).
- `INFY_VOICE_RVC_PYTHON` / `INFY_VOICE_RVC_APPLIO_DIR`: RVC virtualenv and Applio source directory.
- `INFY_VOICE_RVC_MODEL_PATH` / `INFY_VOICE_RVC_INDEX_PATH`: RVC `.pth` and `.index` files.
- `INFY_VOICE_RVC_PITCH` / `INFY_VOICE_RVC_INDEX_RATE` / `INFY_VOICE_RVC_PROTECT`: RVC timbre shaping.
- `INFY_VOICE_RVC_F0_METHOD`: `rmvpe` (best), `fcpe`, or `crepe` (lower VRAM).
- `INFY_VOICE_RVC_TIMEOUT_MS`: RVC conversion timeout (default `120000`). RVC failure falls back to the normal TTS voice.

See `.env.example` for the full annotated list.

### Enabling mention replies

1. Open <https://discord.com/developers/applications/1564278166816694393/bot> → **Privileged Gateway Intents** → enable **MESSAGE CONTENT INTENT** → Save.
2. Set `INFY_MENTION_REPLY_ENABLED=true` (the live `.env` already has this).
3. Restart the bot. `/ping` should report `Mention replies: on`.

If the intent is not granted, the bot logs a warning and stays online in slash-only
mode — it does not crash-loop. `chat.mention` is added to the LLM allowlist
automatically by the mention toggle.

How it behaves:
- A direct user @mention **or a Discord reply to one of Infy-chan's messages** triggers a reply; role mentions and ambient chat are ignored.
- Context is the latest `INFY_MENTION_REPLY_CONTEXT_COUNT` text messages from **today**
  (`INFY_TIMEZONE`) in the same channel, capped and sanitised. Bot messages are excluded
  from the rolling context to avoid self-repetition; a replied-to message is passed
  separately as context. Nothing is stored.
- Discord shows **"Infy-chan is typing…"** while the local model works.
- One reply per user per cooldown; the bot never pings back (`repliedUser: false`).
- If the model is off or unreachable, it sends a deterministic fallback message instead.
- When web search is enabled, current-info questions are routed through DuckDuckGo
  before the model answers. The model gets bounded snippets and page text marked as
  untrusted, must cite results, and the bot appends a deterministic `Sources:` footer.
  If search or page fetch fails, the reply says so instead of guessing.

### Enabling web search

1. Run the local Crawl API (`C:\App\crawl-api`) with the `/search` endpoint on
   `http://127.0.0.1:3000` (or another loopback/private address).
2. Set `INFY_WEB_SEARCH_ENABLED=true` and keep `INFY_CRAWL_API_URL` on loopback or a
   private address. A public Crawl API URL is rejected at config load.
3. Restart the bot. `/ping` should report `Web search: on`.

The integration sends `store:false` and `blockPrivate:true` to Crawl API so search
pages are not saved to `D:\crawl-data`, and neither the query page nor result pages can
reach loopback, private ranges, or cloud metadata addresses. Search queries and result
URLs do leave this machine through DuckDuckGo; page content is treated as untrusted text
and is never executed. See `.env.example` for all bounds and timeouts.

### Enabling RAG (crawl + local index)

RAG requires web search to be enabled (it shares the Crawl API).

1. Set `INFY_RAG_ENABLED=true` and `INFY_WEB_SEARCH_ENABLED=true`, then restart.
2. Crawl a page into the index: `/rag add https://example.com/some-page` (admin-only).
3. Mention Infy-chan with a question — if the index has relevant pages, the answer
   is grounded in the crawled chunks instead of a fresh crawl.
4. Use `/rag search <query>` to test the index, `/rag list` to see indexed documents,
   and `/rag remove <url>` to delete one (admin-only).

RAG chunks are stored in the same SQLite database as the rest of the bot. Each page
is split into overlapping chunks (~800 chars by default) and indexed with FTS5.
Retrieval is pure BM25 keyword matching — fast, dependency-free, and explainable —
so there's no embedding model to download or GPU memory to sacrifice.

### Enabling voice / TTS

1. Install the optional Edge voice: `python -m pip install edge-tts` (or set
   `INFY_VOICE_TTS_PROVIDER=sapi` to stay fully local on Windows).
2. Give the bot **Connect** and **Speak** in the voice channels it may use. The
   bot only joins on command; it never follows users automatically.
3. Set `INFY_VOICE_ENABLED=true`, then restart. `/voice status` reports the
   connection and TTS backend.
4. Join a voice channel and run `/voice join` (admin). Use `/voice say` to speak
   text, or enable `INFY_VOICE_SPEAK_MENTIONS=true` to read mention replies
   aloud while connected.

Spoken replies are plain text: markdown, code fences, URLs, source footers,
mentions, and emoji are removed before synthesis, and long replies are cut at a
sentence boundary. A mention reply is only spoken when the author is in the same
voice channel as the bot, so text chat elsewhere cannot make it talk. Edge TTS
sends the spoken text to Microsoft's online service; use `sapi` if that is not
acceptable. Audio is played through the bundled `ffmpeg-static` binary, and
temporary files are deleted after playback.

For a brighter anime-style delivery, raise `INFY_VOICE_TTS_PITCH_HZ` (try
`+20` to `+30`) and `INFY_VOICE_TTS_RATE_PERCENT` (try `+5` to `+10`). Keep the
changes moderate so Indonesian vowels stay clear.

For an East Asian timbre, try `ja-JP-NanamiNeural` (Japanese anime-ish),
`zh-CN-XiaoyiNeural` (Mandarin cartoon), or `ko-KR-SunHiNeural` (Korean) in
both voice variables. These voices read Indonesian/English with an accent, so
there is a clarity tradeoff. The `mesugaki` mention style adds the cheeky/bratty
wording; it remains SFW, kind, and accuracy-first. It does not apply to literal
`/voice say` text.

### Optional RVC timbre (Miku-style)

RVC can replace the Edge/SAPI timbre with a trained voice model, for example a
community Vestia Zeta or Hatsune Miku model. It runs locally, needs a separate
Python environment with PyTorch/CUDA, and uses GPU time. The bot keeps the
normal TTS voice if RVC is disabled, the model is missing, or conversion fails.

The integration is built around [Applio](https://github.com/IAHispano/Applio).
Instead of running `core.py infer` per line (which re-imports PyTorch and costs
~45 s every time), the bot keeps Applio's JSON-lines worker
(`rvc/infer/worker.py`) alive and streams jobs to it: one worker start (~5 s,
warmed in the background at boot), then roughly 1.2 s per 6.5 s utterance on a
GTX 1650. The `rvc/` directory and `.rvc-venv/` are ignored by git because they
are large and machine-specific.

```powershell
# 1. Put Applio source in rvc/Applio-main. A release zip is fine.
# 2. Create the isolated Python environment (Python 3.12 recommended).
uv venv .rvc-venv --python 3.12
uv pip install --python .rvc-venv\Scripts\python.exe `
  -r rvc\Applio-main\requirements-engine.txt `
  --extra-index-url https://download.pytorch.org/whl/cu128 `
  --index-strategy unsafe-best-match

# 3. Download a model into rvc/models/<name>/ (model.pth + model.index).
#    The live default is Vestia Zeta:
#    rvc/models/zeta/zetav2.pth + rvc/models/zeta/zetav2.index
#    Source: huggingface.co/spaces/megaaziib/hololive-rvc-models-v2
#    (weights/hololive-id/zeta/)
# 4. Download Applio's embedder, pitch predictor, and ffmpeg helpers.
Push-Location rvc\Applio-main
..\..\.rvc-venv\Scripts\python.exe core.py prerequisites --no-pretraineds-hifigan --models --exe
Pop-Location

# 5. Enable it in .env and restart.
# INFY_VOICE_RVC_ENABLED=true
# INFY_VOICE_RVC_MODEL_PATH=rvc/models/zeta/zetav2.pth
# INFY_VOICE_RVC_INDEX_PATH=rvc/models/zeta/zetav2.index
```

RVC is slower than Edge TTS, especially on a 4 GB laptop GPU. The worker is
started lazily (and pre-warmed at boot), so the first line after a restart pays
the embedder/model load while later lines stay near real time. Start with
`INFY_VOICE_RVC_F0_METHOD=rmvpe`, then try `fcpe` if CUDA runs out of memory.
`INFY_VOICE_RVC_PITCH=0` is the neutral setting; small shifts (`-3` to `+6`) are
usually enough. Keep `INFY_VOICE_TTS_MAX_CHARS` moderate because conversion time
grows with audio length. A crashed or timed-out worker is restarted on the next
line; the text reply is always posted before the audio is converted.

Vestia Zeta is a Hololive Indonesia talent; the voicebank and character belong to
Cover Corp. The Miku voicebank and character are owned by Crypton Future Media.
Community RVC models have their own licenses and provenance. Use them only for
lawful, non-deceptive personal projects, credit the model author, and do not
present the result as the official character or a real person's voice.

## Commands

- `/status all` — Overview of all monitored services.
- `/status site <name>` — Check state of a specific service.
- `/status history <monitor>` — View transition history.
- `/status refresh` — Force an immediate poll.
- `/status brief <monitor>` — One-sentence plain-language snapshot (local narration).
- `/itk-watch show [host]` — Live HTTP probe results for the ITK estate.
- `/itk-watch history <host>` — Confirmed transitions for one host.
- `/itk-watch add|remove <host>` — Manage probed hostnames (admin).
- `/security latest` — Top relevant CVEs.
- `/security cve <id>` — Look up details for a CVE.
- `/security kev` — View recently exploited vulnerabilities.
- `/security digest` — Publish a security digest now (admin).
- `/repo weekly` — View current repo of the week.
- `/repo suggest <url>` — Submit a community repo.
- `/quiz` — Daily informatics quiz.
- `/convert <expr>` — Unit converter.
- `/gpa <entries>` — Weighted GPA calculator.
- `/daily` - Daily engineering quote.
- `/voice join [channel]` - Join a voice channel (admin).
- `/voice leave` - Leave voice (admin).
- `/voice say <text>` - Speak text in the bot's voice channel.
- `/voice status` - Voice connection and TTS backend.
- `/bug report <body>` — Submit a bug report.
- `/bug list` / `/bug close <id>` — Triage the report queue (admin).
- `/settings show` — Where each stream of posts resolves.
- `/settings channel <target> <channel>` — Repoint a target without a restart (admin).
- `/settings reset <target>` — Drop a runtime override (admin).
- `/announce <message> [target] [ping_role]` — Post as the bot (admin; never `@everyone` from text).
- `/ping` & `/about` — Health and identity information.
- `@Infy-chan <question>` — LLM answer using today's channel context (opt-in; see above).
- `/help` — Show the full command list.

## Testing & Maintenance

Run the automated test suite:
```powershell
npm test
```

Manage background process:
```powershell
.\scripts\manage-service.ps1 status
.\scripts\manage-service.ps1 start
.\scripts\manage-service.ps1 restart
.\scripts\manage-service.ps1 stop
```
