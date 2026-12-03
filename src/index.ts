/**
 * Main application entry point — wires all feature modules, repositories,
 * scheduler, slash commands, and connects to Discord.
 */

import { loadConfig, requireDiscord, configSummary } from "./config.ts";
import { Logger } from "./utils/logger.ts";
import { openDatabase } from "./database/index.ts";
import { MonitorRepo } from "./database/monitor-repo.ts";
import { SecurityRepo, PublicationRepo, RepoRepo, KvRepo } from "./database/repos.ts";
import { BugRepo, DiscoveryRepo } from "./database/bug-repo.ts";
import { SiteWatchRepo } from "./database/site-watch-repo.ts";
import { QuizRepo } from "./database/quiz-repo.ts";
import { collectSecretCandidates } from "./utils/redact.ts";
import { DiscordBot, registerSlashCommands } from "./discord/client.ts";
import { VoiceChannel } from "discord.js";
import { HttpClient } from "./utils/http.ts";
import { KumaClient } from "./services/uptime-kuma.ts";
import { KumaLocalSource } from "./services/kuma-local.ts";
import { MonitorTracker } from "./services/monitor-tracker.ts";
import { StatusFeature } from "./features/status.ts";
import { NvdClient, type CveRecord } from "./services/nvd.ts";
import { KevClient } from "./services/cisa-kev.ts";
import { RelevanceScorer } from "./services/relevance.ts";
import type { ScoredCve } from "./services/relevance.ts";
import { SecurityFeature } from "./features/security.ts";
import { GithubTrendingClient } from "./services/github-trending.ts";
import { RepoFeature } from "./features/repo.ts";
import { ItkDiscoveryService } from "./services/itk-discovery.ts";
import { SiteWatchFeature } from "./services/site-watch.ts";
import { MentionChatFeature } from "./features/mention-chat.ts";
import { CrawlApiClient } from "./services/crawl-api.ts";
import { WebResearchService } from "./services/web-research.ts";
import { RagRepository } from "./database/rag-repo.ts";
import { RagService } from "./services/rag.ts";
import { RvcService } from "./services/rvc.ts";
import { TtsService } from "./services/tts.ts";
import { VoiceService } from "./services/voice.ts";
import { CHANNEL_TARGETS, ChannelSettings } from "./services/channel-settings.ts";
import type { ChannelTarget } from "./services/channel-settings.ts";
import { LlmClient } from "./services/llm.ts";
import {
  promptIncidentBrief,
  promptStatusSnapshot,
  promptDigestIntro,
  promptCveExplain,
  promptRepoBlurb,
  promptQuizExplanation,
  promptBugSeverity,
  promptDiscoveryHint,
  toRequest,
} from "./services/llm-prompts.ts";
import { Scheduler, buildJobs } from "./scheduler.ts";
import { DiscordChannelSender, BufferedSender, DisabledSender } from "./discord/publisher.ts";
import type { ChannelSender } from "./discord/publisher.ts";
import {
  computeGpa,
  convert,
  parseConversion,
  quizCardFor,
  gradeQuiz,
  applyQuizAnswer,
  dailyLineFor,
  helpLines,
} from "./features/utilities.ts";
import { QUIZ_BANK } from "./data/quiz.ts";
import { DAILY_LINES, DIALOGUE } from "./data/daily.ts";
import { COMMAND_HELP } from "./discord/commands.ts";
import { statusEmoji, clamp, compactNumber, formatNumber, sanitizeMentionText, sanitizeProse } from "./utils/format.ts";
import { dayKeyInZone } from "./utils/time.ts";

async function main() {
  const config = loadConfig();
  const secrets = collectSecretCandidates([config.discord?.token, config.core.nvdApiKey, config.core.githubToken]);
  const logger = new Logger(
    {
      level: config.core.logLevel,
      file: config.core.logFile || undefined,
      forbidden: secrets,
    },
    { service: "infy-chan" },
  );

  logger.info("infy-chan starting", { version: "0.1.0", node: process.version });

  if (config.issues.length > 0) {
    for (const issue of config.issues) {
      logger.warn("config validation issue", { issue });
    }
  }

  for (const line of configSummary(config)) {
    logger.info(line);
  }

  if (config.missingForLive.length > 0) {
    logger.error("cannot start: missing required Discord settings", {
      missing: config.missingForLive,
    });
    process.exit(1);
  }

  const discordConfig = requireDiscord(config);
  const db = openDatabase(config.core.dbPath, (msg) => logger.info(msg));
  logger.info("database ready", { path: config.core.dbPath });

  // Repositories
  const monitorRepo = new MonitorRepo(db);
  const securityRepo = new SecurityRepo(db);
  const publicationRepo = new PublicationRepo(db);
  const repoRepo = new RepoRepo(db);
  const kvRepo = new KvRepo(db);
  const bugRepo = new BugRepo(db);
  const discoveryRepo = new DiscoveryRepo(db);
  const quizRepo = new QuizRepo(db);
  const siteWatchRepo = new SiteWatchRepo(db);

  // Core HTTP Client
  const http = new HttpClient({
    userAgent: config.core.httpUserAgent,
    timeoutMs: config.core.httpTimeoutMs,
    onWarn: (msg, fields) => logger.warn(msg, fields),
  });

  // Local narration. Off unless explicitly enabled; every call site has a
  // deterministic fallback, so a dead model is invisible to users beyond the
  // missing one-line summary.
  const llm = new LlmClient({
    http,
    logger,
    enabled: config.core.llmEnabled,
    baseUrl: config.core.llmBaseUrl,
    model: config.core.llmModel,
    timeoutMs: config.core.llmTimeoutMs,
    maxTokens: config.core.llmMaxTokens,
    concurrency: config.core.llmConcurrency,
    queueDepth: config.core.llmQueueDepth,
    breakerThreshold: config.core.llmBreakerThreshold,
    breakerCooldownMs: config.core.llmBreakerCooldownMs,
    features: config.core.llmFeatures,
    maxInputChars: config.core.llmMaxInputChars,
  });

  // Opt-in web research. DuckDuckGo is reached through the loopback Crawl API;
  // the model only sees normalised, bounded evidence and a deterministic source
  // footer. A dead browser or search endpoint produces an honest refusal.
  const webResearch = config.core.webSearchEnabled
    ? new WebResearchService({
        crawl: new CrawlApiClient({
          http,
          baseUrl: config.core.crawlApiUrl,
          timeoutMs: config.core.crawlApiTimeoutMs,
          logger,
        }),
        logger,
        maxResults: config.core.webSearchMaxResults,
        fetchPages: config.core.webSearchFetchPages,
        maxPageChars: config.core.webSearchMaxPageChars,
        cacheTtlMs: config.core.webSearchCacheTtlMs,
      })
    : undefined;

  // RAG: crawl + SQLite FTS5 index for retrieval-augmented mention answers.
  // Depends on the Crawl API client (same base URL as web research).
  const ragRepo = config.core.webSearchEnabled ? new RagRepository(db) : undefined;
  const rag = config.core.ragEnabled && ragRepo && webResearch
    ? new RagService({
        crawl: new CrawlApiClient({
          http,
          baseUrl: config.core.crawlApiUrl,
          timeoutMs: config.core.crawlApiTimeoutMs,
          logger,
        }),
        repo: ragRepo,
        logger,
        chunkChars: config.core.ragChunkChars,
        chunkOverlap: config.core.ragChunkOverlap,
        maxChunks: config.core.ragMaxChunks,
        maxContextChars: config.core.ragMaxContextChars,
      })
    : undefined;

  // Runtime channel routing: kv override -> env -> documented fallback.
  const channelSettings = new ChannelSettings({
    kv: kvRepo,
    core: config.core,
    onLog: (message, fields) => logger.info(message, fields),
  });
  for (const entry of channelSettings.describeAll()) {
    logger.info("channel target resolved", {
      target: entry.target,
      channelId: entry.channelId,
      source: entry.source,
    });
  }

  // Services & Features Setup
  // Feature A: Status source (Local DB preferred if present, else fallback to API slug)
  const defaultKumaDb = "C:\\Apps\\uptime-kuma\\data\\kuma.db";
  const kumaDbPath = config.core.kumaDbPath || defaultKumaDb;
  const statusSource = config.core.kumaStatusSlug
    ? new KumaClient({ baseUrl: config.core.kumaBaseUrl, statusSlug: config.core.kumaStatusSlug, http })
    : new KumaLocalSource({ dbPath: kumaDbPath, logger });

  const tracker = new MonitorTracker(db, monitorRepo, {
    confirmCount: config.core.statusConfirmCount,
    confirmWindowMs: config.core.statusConfirmWindowMs,
    staleAfterMs: config.core.statusStaleAfterMs,
  });

  // Discord Bot Client
  let publisherSender: ChannelSender = new DisabledSender("initializing");
  let mentionChat: MentionChatFeature | undefined;
  let voiceService: VoiceService | undefined;
  let rvcService: RvcService | undefined;

  const bot = new DiscordBot({
    config: discordConfig,
    logger,
    messageIntents: config.core.mentionReplyEnabled,
    voiceEnabled: config.core.voiceEnabled,
    onMessage: (message) => mentionChat?.handle(message),
    onReady: () => {
      logger.info("bot is online", {
        user: bot.user?.tag,
        mentionReplies: config.core.mentionReplyEnabled
          ? bot.messageRepliesActive
            ? "active"
            : "disabled — Message Content intent not granted"
          : "off",
        webSearch: config.core.webSearchEnabled
          ? `${config.core.webSearchAuto ? "auto" : "explicit"} via ${config.core.crawlApiUrl}`
          : "off",
        voice: config.core.voiceEnabled
          ? `on · TTS ${voiceService?.status(discordConfig.guildId ?? "").tts ?? "initializing"}`
          : "off",
      });
    },
    onError: (error) => {
      logger.error("discord error", { error: error.message });
    },
  });

  if (config.core.voiceEnabled) {
    const rvc = config.core.voiceRvcEnabled
      ? new RvcService(
          {
            pythonPath: config.core.voiceRvcPython,
            applioDir: config.core.voiceRvcApplioDir,
            modelPath: config.core.voiceRvcModelPath,
            indexPath: config.core.voiceRvcIndexPath,
            pitch: config.core.voiceRvcPitch,
            indexRate: config.core.voiceRvcIndexRate,
            f0Method: config.core.voiceRvcF0Method,
            protect: config.core.voiceRvcProtect,
            timeoutMs: config.core.voiceRvcTimeoutMs,
            logger,
          },
          process.cwd(),
        )
      : undefined;
    rvcService = rvc;
    // Pull the worker up in the background so the first spoken line does not pay
    // the PyTorch/CUDA startup cost. Failure just means the plain TTS timbre.
    if (rvc) void rvc.prewarm();
    const tts = new TtsService({
      provider: config.core.voiceTtsProvider,
      pythonPath: config.core.voiceTtsPython,
      voiceId: config.core.voiceTtsVoiceId,
      voiceEn: config.core.voiceTtsVoiceEn,
      sapiVoice: config.core.voiceTtsSapiVoice,
      timeoutMs: config.core.voiceTtsTimeoutMs,
      maxChars: config.core.voiceTtsMaxChars,
      pitchHz: config.core.voiceTtsPitchHz,
      ratePercent: config.core.voiceTtsRatePercent,
      rvc,
      logger,
    });
    voiceService = new VoiceService({
      client: bot.client,
      tts,
      logger,
      idleDisconnectMs: config.core.voiceIdleDisconnectMs,
    });
    logger.info("voice enabled", {
      tts: tts.describe(),
      rvc: rvc?.describe() ?? "off",
      rvcTimeoutMs: config.core.voiceRvcTimeoutMs,
      mentionSpeech: config.core.voiceSpeakMentions,
      idleDisconnectMs: config.core.voiceIdleDisconnectMs,
    });
  }

  // Opt-in conversational replies. Only reached when the privileged intent was
  // granted; otherwise DiscordBot never attaches a message listener.
  mentionChat = new MentionChatFeature({
    client: bot.client,
    llm,
    logger,
    timezone: config.core.timezone,
    guildId: discordConfig.guildId,
    guildIds: discordConfig.guildIds,
    cooldownMs: config.core.mentionReplyCooldownMs,
    contextCount: config.core.mentionReplyContextCount,
    maxChars: config.core.mentionReplyMaxChars,
    timeoutMs: config.core.mentionReplyTimeoutMs,
    style: config.core.mentionReplyStyle,
    web: webResearch
      ? {
          research: webResearch,
          auto: config.core.webSearchAuto,
          modelInitiated: config.core.webSearchModelInitiated,
        }
      : undefined,
    rag,
    speak:
      config.core.voiceSpeakMentions && voiceService
        ? (text, message) => {
            const guildId = message.guildId;
            if (!guildId || !voiceService?.isConnected(guildId)) return;
            const authorChannel = message.guild?.voiceStates.cache.get(message.author.id)?.channelId;
            if (!authorChannel || authorChannel !== voiceService.channelId(guildId)) return;
            return voiceService.speak(guildId, text);
          }
        : undefined,
  });

  if (config.core.testMode) {
    publisherSender = new BufferedSender({ logger, reason: "test mode enabled" });
  } else {
    publisherSender = new DiscordChannelSender({
      resolve: async (channelId) => {
        try {
          const ch = await bot.client.channels.fetch(channelId);
          if (ch && "send" in ch && typeof ch.send === "function") {
            return ch as unknown as import("./discord/publisher.ts").SendableChannel;
          }
        } catch (err) {
          logger.warn("failed resolving channel", { channelId, error: String(err) });
        }
        return null;
      },
      logger,
    });
  }

  const statusFeature = new StatusFeature({
    kuma: statusSource,
    db,
    repo: monitorRepo,
    tracker,
    sender: publisherSender,
    alertChannelId: config.core.alertChannelId ?? null,
    resolveAlertChannel: () => channelSettings.resolve("alerts"),
    narrate: llm.featureEnabled("status.brief")
      ? (input) => llm.complete(toRequest(promptIncidentBrief(input)))
      : undefined,
    outageRoleId: config.core.outageRoleId ?? null,
    announceAllowlist: config.core.statusAnnounceAllowlist,
    logger,
    refreshCooldownMs: config.core.statusRefreshCooldownMs,
    confirmWindowMs: config.core.statusConfirmWindowMs,
  });

  // Feature B: Security Radar
  const nvd = new NvdClient({
    http,
    apiKey: config.core.nvdApiKey || undefined,
    onKeyRejected: () => logger.warn("NVD API key rejected by upstream; fallen back to keyless mode"),
    onWarn: (msg) => logger.warn(msg),
  });
  const kev = new KevClient({ http });
  const scorer = new RelevanceScorer({
    keywords: config.core.securityKeywords,
    minCvss: config.core.securityMinCvss,
    nowMs: Date.now(),
  });
  const securityFeature = new SecurityFeature({
    nvd,
    kev,
    scorer,
    securityRepo,
    publicationRepo,
    kv: kvRepo,
    logger,
    minCvss: config.core.securityMinCvss,
    maxItems: config.core.securityMaxItems,
    retentionDays: config.core.securityRetentionDays,
  });

  // Feature C: GitHub Repo
  const trending = new GithubTrendingClient({ http });
  const repoFeature = new RepoFeature({
    trending,
    repoRepo,
    publicationRepo,
    kv: kvRepo,
    sender: publisherSender,
    channelId: config.core.repoChannelId ?? null,
    resolveChannel: () => channelSettings.resolve("repo"),
    narrate: llm.featureEnabled("repo.blurb")
      ? (input) => llm.complete(toRequest(promptRepoBlurb(input)))
      : undefined,
    fetchReadme: llm.featureEnabled("repo.blurb")
      ? async (fullName) => {
          // raw.githubusercontent.com is public and unauthenticated; a missing or
          // rate-limited README simply means the blurb uses the description alone.
          const res = await http.get(`https://raw.githubusercontent.com/${fullName}/HEAD/README.md`, {
            maxBytes: 8_192,
            timeoutMs: 8_000,
          });
          return res.text;
        }
      : undefined,
    logger,
    candidateCount: config.core.repoCandidates,
  });

  // Feature E: ITK live watch. Host index from Kuma is computed lazily so a
  // status poll that happens after construction still counts for dedupe.
  const kumaHostIndex = (): ReadonlySet<string> => {
    const out = new Set<string>();
    for (const state of monitorRepo.getAllStates()) {
      if (!state.url) continue;
      try {
        out.add(new URL(state.url).hostname.toLowerCase());
      } catch {
        /* ignore malformed monitor URLs */
      }
    }
    return out;
  };

  const siteWatch = new SiteWatchFeature({
    http,
    repo: siteWatchRepo,
    kv: kvRepo,
    logger,
    sender: publisherSender,
    resolveChannel: () => channelSettings.resolve("itk"),
    hosts: config.core.itkWatchHosts,
    allowSuffixes: config.core.itkWatchAllowSuffixes,
    intervalMs: config.core.itkWatchIntervalMs,
    timeoutMs: config.core.itkWatchTimeoutMs,
    slowMs: 3_000,
    confirmCount: config.core.statusConfirmCount,
    confirmWindowMs: config.core.statusConfirmWindowMs,
    boardEnabled: config.core.itkWatchBoard,
    announceRecovery: config.core.itkWatchAnnounceRecovery,
    announceEveryone: config.core.announceEveryone,
    outageRoleId: config.core.outageRoleId ?? null,
    suppressKumaDups: config.core.itkWatchSuppressKumaDups,
    kumaHostIndex,
  });

  // Passive Discovery
  const discovery = new ItkDiscoveryService({ http, repo: discoveryRepo, logger });

  /**
   * Publish one security digest. The deterministic text is sent first; an
   * optional one-paragraph intro is appended by editing the message, so a slow
   * model never delays or blocks the digest.
   */
  async function publishSecurityDigest(channelId: string, header: string) {
    return securityFeature.runDigest(async (items) => {
      const out = items
        .map((item) => `• **${item.cve.cveId}** (Score: ${item.score}): ${clamp(item.cve.description, 140)}`)
        .join("\n");
      const base = `${header}\n\n${out}`;
      const sent = await publisherSender.send(channelId, { content: base });
      if (!sent.ok && !sent.skipped) {
        // Let runDigest mark the claim failed instead of recording a digest that
        // never reached the channel.
        throw new Error(sent.error ?? "digest send failed");
      }
      if (sent.ok && sent.messageId) {
        void appendDigestIntro(channelId, sent.messageId, base, items);
      }
      return sent.messageId;
    });
  }

  async function appendDigestIntro(
    channelId: string,
    messageId: string,
    base: string,
    items: readonly ScoredCve[],
  ): Promise<void> {
    if (!llm.featureEnabled("security.digest")) return;
    const intro = await llm.complete(
      toRequest(
        promptDigestIntro({
          itemCount: items.length,
          kevCount: items.filter((item) => item.kev).length,
          topSeverity: items[0]?.cve.cvssSeverity ?? null,
          summaries: items.slice(0, 12).map((item) => `${item.cve.cveId}: ${clamp(item.cve.description, 160)}`),
        }),
      ),
    );
    if (!intro) return;
    const content = `${base}\n\n_${intro}_`;
    if (content.length > 1_990) return;
    const result = await publisherSender.edit(channelId, messageId, { content });
    if (!result.ok && !result.skipped) logger.warn("digest narration edit failed", { error: result.error });
  }

  // Slash Command Handlers
  const refreshCooldowns = new Map<string, number>();

  function isAdmin(userId: string): boolean {
    return config.core.adminUserIds.includes(userId);
  }

  // Helper to enforce admin check
  function checkAdmin(userId: string): boolean {
    return isAdmin(userId);
  }

  bot.registerCommand("voice", async (i) => {
    const guild = i.guild;
    const guildId = i.guildId;
    if (!guild || !guildId) {
      await i.reply({ content: "Voice commands only work inside a server.", ephemeral: true });
      return;
    }
    if (!voiceService) {
      await i.reply({
        content: "Voice is disabled. Set `INFY_VOICE_ENABLED=true` and restart Infy-chan.",
        ephemeral: true,
      });
      return;
    }

    const sub = i.options.data[0]?.name ?? "status";
    let deferred = false;
    const fail = async (error: unknown): Promise<void> => {
      const message = error instanceof Error ? error.message : String(error);
      if (deferred || i.deferred || i.replied) {
        await i.editReply({ content: `Voice error: ${message}` }).catch(() => {});
      } else {
        await i.reply({ content: `Voice error: ${message}`, ephemeral: true }).catch(() => {});
      }
    };

    try {
      if (sub === "status") {
        const status = voiceService.status(guildId);
        const where = status.connected ? `#${status.channelName ?? status.channelId ?? "voice"}` : "not connected";
        const queue = status.queued > 0 ? ` · ${status.queued} queued` : "";
        await i.reply({
          content:
            `**Voice:** \`${where}\`${queue}\n` +
            `**TTS:** \`${status.tts}\`\n` +
            `**Mention speech:** \`${config.core.voiceSpeakMentions ? "on" : "off"}\``,
          ephemeral: true,
        });
        return;
      }

      if (sub === "join") {
        if (!checkAdmin(i.user.id)) {
          await i.reply({
            content: "Only an Infy-chan admin can make me join voice. You can use `/voice say` while I am in your channel.",
            ephemeral: true,
          });
          return;
        }
        const channelId = i.options.data[0]?.options?.find((o) => o.name === "channel")?.value;
        let channel: VoiceChannel | null = null;
        if (channelId) {
          const fetched = await guild.channels.fetch(String(channelId));
          if (fetched instanceof VoiceChannel) channel = fetched;
        } else {
          const state = guild.voiceStates.cache.get(i.user.id);
          if (state?.channel instanceof VoiceChannel) channel = state.channel;
        }
        if (!channel) {
          await i.reply({
            content: "Join a voice channel first, or pass the `channel` option.",
            ephemeral: true,
          });
          return;
        }
        deferred = true;
        await i.deferReply({ ephemeral: true });
        const joined = await voiceService.join(guild, channel);
        await i.editReply({ content: `Joined **${joined.channelName}**.` });
        return;
      }

      if (sub === "leave") {
        if (!checkAdmin(i.user.id)) {
          await i.reply({
            content: "Only an Infy-chan admin can make me leave voice.",
            ephemeral: true,
          });
          return;
        }
        deferred = true;
        await i.deferReply({ ephemeral: true });
        const left = voiceService.leave(guildId);
        await i.editReply({
          content: left ? "Left the voice channel." : "I am not connected to a voice channel.",
        });
        return;
      }

      if (sub === "say") {
        const text = String(
          i.options.data[0]?.options?.find((o) => o.name === "text")?.value ?? "",
        ).trim();
        if (!text) {
          await i.reply({ content: "Give me something to say.", ephemeral: true });
          return;
        }

        const state = guild.voiceStates.cache.get(i.user.id);
        const userChannel = state?.channel instanceof VoiceChannel ? state.channel : null;
        const connectedChannel = voiceService.channelId(guildId);
        const admin = checkAdmin(i.user.id);
        if (connectedChannel && !admin && userChannel?.id !== connectedChannel) {
          await i.reply({
            content: "Join the voice channel I am in before using `/voice say`.",
            ephemeral: true,
          });
          return;
        }
        if (!connectedChannel) {
          if (!admin) {
            await i.reply({
              content: "Only an Infy-chan admin can bring me into voice. Ask an admin to use `/voice join`.",
              ephemeral: true,
            });
            return;
          }
          if (!userChannel) {
            await i.reply({
              content: "Join a voice channel first, or use `/voice join channel:<name>`.",
              ephemeral: true,
            });
            return;
          }
        }

        deferred = true;
        await i.deferReply({ ephemeral: true });
        if (!connectedChannel && userChannel) {
          await voiceService.join(guild, userChannel);
        }
        await voiceService.speak(guildId, text);
        await i.editReply({ content: "Spoken." });
        return;
      }

      await i.reply({ content: "Unknown voice subcommand.", ephemeral: true });
    } catch (error) {
      await fail(error);
    }
  });

  bot.registerCommand("ping", async (i) => {
    const kumaHealth = await statusSource.ping();
    const itk = siteWatch.overview();
    const llmState = llm.state();
    await i.reply({
      content:
        `🏓 **Pong!** Infy-chan is online.\n` +
        `• **Bot:** online\n` +
        `• **Source:** \`${statusSource.kind}\` (${kumaHealth.detail})\n` +
        `• **NVD Keyless fallback active:** \`${String(nvd.credentialRejected)}\`\n` +
        `• **ITK watch:** \`${config.core.itkWatchEnabled ? `${itk.rows.length} hosts${itk.lastError ? ` · ${itk.lastError}` : ""}` : "off"}\`\n` +
        `• **Local LLM:** \`${llm.enabled ? `${llmState === "closed" ? "healthy" : llmState} · ${config.core.llmModel}` : "off"}\`\n` +
        `• **Mention replies:** \`${
          config.core.mentionReplyEnabled
            ? bot.messageRepliesActive
              ? llm.featureEnabled("chat.mention")
                ? "on"
                : "fallback (chat.mention not allowed)"
              : "disabled (Message Content intent missing)"
            : "off"
        }\`\n` +
        `• **Web search:** \`${
          config.core.webSearchEnabled
            ? `${config.core.webSearchAuto ? "auto" : "explicit"} · DuckDuckGo via ${config.core.crawlApiUrl}`
            : "off"
        }\`\n` +
        `• **Timezone:** \`${config.core.timezone}\``,
      ephemeral: true,
    });
  });

  bot.registerCommand("about", async (i) => {
    await i.reply({
      content:
        `**Infy-chan — ITK Informatics Community Companion**\n\n` +
        `${DIALOGUE.about[0]}\n\n` +
        `**Privacy:** ${DIALOGUE.privacy[0]}\n\n` +
        `**Limitations:** ${DIALOGUE.limits[0]}`,
      ephemeral: true,
    });
  });

  bot.registerCommand("help", async (i) => {
    const lines = helpLines(COMMAND_HELP);
    await i.reply({
      content: `**Infy-chan Commands:**\n\n` + lines.join("\n"),
      ephemeral: true,
    });
  });

  bot.registerCommand("status", async (i) => {
    const sub = i.options.data[0]?.name;

    if (sub === "site") {
      const siteOpt = i.options.data[0]?.options?.find((o) => o.name === "name")?.value;
      const query = String(siteOpt ?? "");
      const matches = statusFeature.find(query);
      if (matches.length === 0) {
        await i.reply({ content: `No monitored service found matching \`${query}\`.`, ephemeral: true });
        return;
      }
      const out = matches
        .map((m) => `${statusEmoji(m.confirmedStatus)} **${m.displayName}**: \`${m.confirmedStatus.toUpperCase()}\` (${m.url ?? "no URL"})`)
        .join("\n");
      await i.reply({ content: out, ephemeral: true });
      return;
    }

    if (sub === "brief") {
      if (!llm.featureEnabled("status.brief")) {
        await i.reply({
          content: "Local narration is disabled. Enable it with `INFY_LLM_ENABLED=true` and `status.brief` in `INFY_LLM_FEATURES`.",
          ephemeral: true,
        });
        return;
      }
      const monOpt = i.options.data[0]?.options?.find((o) => o.name === "monitor")?.value;
      const query = String(monOpt ?? "");
      const matches = statusFeature.find(query);
      if (matches.length === 0) {
        await i.reply({ content: `Monitor not found: \`${query}\`.`, ephemeral: true });
        return;
      }
      const mon = matches[0]!;
      await i.deferReply({ ephemeral: true });
      const brief = await llm.complete(
        toRequest(
          promptStatusSnapshot({
            monitor: mon.displayName,
            status: mon.confirmedStatus,
            message: mon.lastMessage,
            latencyMs: mon.lastLatencyMs,
            sinceMs: mon.pendingSinceMs,
          }),
        ),
      );
      const head = `${statusEmoji(mon.confirmedStatus)} **${mon.displayName}** — \`${mon.confirmedStatus.toUpperCase()}\` (${mon.url ?? "no URL"})`;
      await i.editReply({
        content: brief ? `${head}\n\n${brief}` : `${head}\n\n_No narration available right now._`,
      });
      return;
    }

    if (sub === "history") {
      const monOpt = i.options.data[0]?.options?.find((o) => o.name === "monitor")?.value;
      const limOpt = i.options.data[0]?.options?.find((o) => o.name === "limit")?.value;
      const query = String(monOpt ?? "");
      const limit = Number(limOpt ?? 10);
      const matches = statusFeature.find(query);
      if (matches.length === 0) {
        await i.reply({ content: `Monitor not found: \`${query}\`.`, ephemeral: true });
        return;
      }
      const mon = matches[0]!;
      const events = statusFeature.history(mon.monitorId, limit);
      if (events.length === 0) {
        await i.reply({ content: `No transition events recorded for **${mon.displayName}**.`, ephemeral: true });
        return;
      }
      const lines = events.map(
        (e) => `• <t:${Math.floor(e.observedAtMs / 1000)}:R>: \`${e.fromStatus}\` → \`${e.toStatus}\` (${e.reason || "no reason"})`,
      );
      await i.reply({
        content: `**History for ${mon.displayName}:**\n${lines.join("\n")}`,
        ephemeral: true,
      });
      return;
    }

    if (sub === "refresh") {
      const now = Date.now();
      const last = refreshCooldowns.get(i.user.id) ?? 0;
      if (now - last < config.core.statusRefreshCooldownMs) {
        const wait = Math.ceil((config.core.statusRefreshCooldownMs - (now - last)) / 1000);
        await i.reply({ content: `Cooldown active. Please wait ${wait}s before refreshing again.`, ephemeral: true });
        return;
      }
      refreshCooldowns.set(i.user.id, now);
      await i.deferReply({ ephemeral: true });
      const res = await statusFeature.pollOnce("manual-refresh");
      await i.editReply({
        content: res.ok
          ? `Status poll completed. Found ${res.monitors} monitors, ${res.transitions.length} transitions.`
          : `Poll failed: ${res.error ?? "unknown error"}.`,
      });
      return;
    }

    if (sub === "discovery") {
      if (!checkAdmin(i.user.id)) {
        await i.reply({ content: "This subcommand is restricted to bot administrators.", ephemeral: true });
        return;
      }
      const candidates = discoveryRepo.list("candidate", 15);
      if (candidates.length === 0) {
        await i.reply({ content: "No discovery candidates awaiting review.", ephemeral: true });
        return;
      }
      const list = candidates
        .map((c) => `• \`${c.hostname}\` (seen ${c.seenCount}x, source: ${c.evidenceSource})`)
        .join("\n");
      await i.reply({ content: `**Passive ITK Candidates (${candidates.length}):**\n${list}`, ephemeral: true });

      // Advisory classification hints, admin-only and opt-in. Sequential on
      // purpose: the local model is single-flight and this is a low-value path.
      if (llm.featureEnabled("discovery.hint")) {
        const hints: string[] = [];
        for (const candidate of candidates.slice(0, 5)) {
          const hint = await llm.complete(
            toRequest(
              promptDiscoveryHint({
                hostname: candidate.hostname,
                evidenceSource: candidate.evidenceSource,
                evidenceDetail: candidate.evidenceDetail,
              }),
              { timeoutMs: 8_000, maxChars: 120 },
            ),
          );
          if (hint) hints.push(`• \`${candidate.hostname}\` — ${hint}`);
        }
        if (hints.length > 0) {
          await i
            .followUp({ content: `**Model hints (advisory):**\n${hints.join("\n")}`, ephemeral: true })
            .catch(() => {});
        }
      }
      return;
    }

    // Default: 'all' or empty overview
    const overview = statusFeature.overview();
    if (overview.monitors.length === 0) {
      await i.reply({ content: "No monitors currently loaded or reachable.", ephemeral: true });
      return;
    }
    const lines = overview.monitors.map(
      (m) =>
        `${statusEmoji(m.confirmedStatus)} **${m.displayName}** — \`${m.confirmedStatus.toUpperCase()}\`${m.lastLatencyMs ? ` (${m.lastLatencyMs}ms)` : ""}`,
    );
    const summary = lines.slice(0, 20).join("\n");
    const extra = lines.length > 20 ? `\n...and ${lines.length - 20} more.` : "";
    await i.reply({
      content: `**Monitored Services (${overview.monitors.length}):**\n${summary}${extra}`,
      ephemeral: true,
    });
  });

  bot.registerCommand("security", async (i) => {
    const sub = i.options.data[0]?.name;

    if (sub === "latest") {
      const limOpt = i.options.data[0]?.options?.find((o) => o.name === "limit")?.value;
      const limit = Number(limOpt ?? 5);
      const items = securityFeature.topItems(limit);
      if (items.length === 0) {
        await i.reply({ content: "No recent CVEs found above the relevance threshold.", ephemeral: true });
        return;
      }
      const msg = items
        .map(
          (item) =>
            `• **${item.cve.cveId}** (Score: ${item.score}/100${item.kev ? " · KEV" : ""})\n  ${clamp(item.cve.description, 160)}`,
        )
        .join("\n\n");
      await i.reply({ content: `**Recent Relevant CVEs:**\n\n${msg}`, ephemeral: true });
      return;
    }

    if (sub === "cve") {
      // Defer before any network or model work: a cache miss hits NVD, and a
      // model call can take seconds. Deferring first keeps the interaction alive
      // and lets the deterministic answer arrive even if narration is slow.
      const wantsExplanation = llm.featureEnabled("security.explain");
      if (wantsExplanation) await i.deferReply({ ephemeral: true });
      const respond = async (text: string) => {
        if (wantsExplanation) {
          await i.editReply({ content: text });
        } else {
          await i.reply({ content: text, ephemeral: true });
        }
      };
      const idOpt = i.options.data[0]?.options?.find((o) => o.name === "id")?.value;
      const cveId = String(idOpt ?? "").trim().toUpperCase();
      let rec: CveRecord | undefined;
      try {
        rec = securityRepo.getByCveId(cveId) ?? (await nvd.byId(cveId));
      } catch (error) {
        await respond(`Lookup for \`${cveId}\` failed: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (!rec) {
        await respond(`CVE \`${cveId}\` not found in local cache or NVD.`);
        return;
      }
      const kevRecord = securityRepo.getKev(cveId);
      let content =
        `**${rec.cveId}**\n` +
        `• **CVSS:** ${rec.cvssScore ?? "n/a"} (${rec.cvssSeverity ?? "unknown"})\n` +
        `• **Status:** ${rec.vulnStatus || "unknown"}\n` +
        `• **KEV Listed:** ${kevRecord ? `Yes (Action: ${kevRecord.requiredAction})` : "No"}\n` +
        `• **Description:** ${clamp(rec.description, 600)}`;

      if (wantsExplanation) {
        // Deterministic text is already built; the model can only append to it.
        const explanation = await llm.complete(
          toRequest(
            promptCveExplain({
              cveId: rec.cveId,
              cvssScore: rec.cvssScore,
              severity: rec.cvssSeverity,
              kev: kevRecord !== null && kevRecord !== undefined,
              kevAction: kevRecord?.requiredAction ?? null,
              description: rec.description,
            }),
          ),
        );
        if (explanation) content += `\n\n**In plain language:** ${explanation}`;
        await i.editReply({ content });
        return;
      }

      await i.reply({ content, ephemeral: true });
      return;
    }

    if (sub === "kev") {
      const daysOpt = i.options.data[0]?.options?.find((o) => o.name === "days")?.value;
      const days = Number(daysOpt ?? 14);
      const allKev = securityRepo.kevIndex();
      const cutoff = Date.now() - days * 86_400_000;
      const recent = [...allKev.values()].filter((k) => k.dateAddedMs && k.dateAddedMs >= cutoff);
      if (recent.length === 0) {
        await i.reply({ content: `No CISA KEV entries added in the last ${days} days.`, ephemeral: true });
        return;
      }
      const lines = recent
        .slice(0, 10)
        .map((k) => `• **${k.cveId}** — ${k.vendorProject} ${k.product}: ${clamp(k.shortDescription, 120)}`);
      await i.reply({
        content: `**CISA KEV Entries (Past ${days}d, ${recent.length} total):**\n${lines.join("\n")}`,
        ephemeral: true,
      });
      return;
    }

    if (sub === "digest") {
      if (!checkAdmin(i.user.id)) {
        await i.reply({ content: "This command is admin-only.", ephemeral: true });
        return;
      }
      await i.deferReply({ ephemeral: true });
      const secChannel = channelSettings.resolve("security");
      if (!secChannel) {
        await i.editReply("No security channel is configured. Set INFY_SECURITY_CHANNEL_ID or use `/settings channel security`.");
        return;
      }
      const res = await publishSecurityDigest(secChannel, "**Security Radar Digest:**");
      await i.editReply(res.published ? `Digest published with ${res.itemCount} items.` : `Digest skipped: ${res.skippedReason}`);
      return;
    }

    await i.reply({ content: "Use `/security latest`, `/security cve <id>`, or `/security kev`.", ephemeral: true });
  });

  bot.registerCommand("repo", async (i) => {
    const sub = i.options.data[0]?.name;

    if (sub === "weekly") {
      const cur = await repoFeature.current();
      if (!cur.winner) {
        await i.reply({ content: "No repo of the week selected yet.", ephemeral: true });
        return;
      }
      const r = cur.winner.repo;
      await i.reply({
        content:
          `📦 **Repo of the Week (${cur.weekKey}):**\n` +
          `**[${r.fullName}](${r.url})**\n` +
          `• **Description:** ${r.description || "No description"}\n` +
          `• **Language:** ${r.language ?? "n/a"} · **Stars:** ${compactNumber(r.stars ?? 0)}\n` +
          `• **Score:** ${cur.winner.score} (${cur.winner.reasons.join(", ")})`,
        ephemeral: true,
      });
      return;
    }

    if (sub === "suggest") {
      const urlOpt = i.options.data[0]?.options?.find((o) => o.name === "url")?.value;
      const noteOpt = i.options.data[0]?.options?.find((o) => o.name === "note")?.value;
      const res = repoFeature.suggest(String(urlOpt ?? ""), i.user.id, noteOpt ? String(noteOpt) : null);
      await i.reply({ content: res.message, ephemeral: true });
      return;
    }

    if (sub === "review") {
      if (!checkAdmin(i.user.id)) {
        await i.reply({ content: "Admin only.", ephemeral: true });
        return;
      }
      const list = repoFeature.pendingSuggestions();
      if (list.length === 0) {
        await i.reply({ content: "No suggestions pending review.", ephemeral: true });
        return;
      }
      const text = list.map((s) => `• [${s.id}] **${s.fullName}** (by <@${s.suggestedBy}>): ${s.note || "no note"}`).join("\n");
      await i.reply({ content: `**Pending Repo Suggestions:**\n${text}`, ephemeral: true });
      return;
    }

    if (sub === "decide") {
      if (!checkAdmin(i.user.id)) {
        await i.reply({ content: "Admin only.", ephemeral: true });
        return;
      }
      const idOpt = i.options.data[0]?.options?.find((o) => o.name === "id")?.value;
      const decOpt = i.options.data[0]?.options?.find((o) => o.name === "decision")?.value;
      const id = Number(idOpt);
      const dec = String(decOpt) as "approved" | "rejected";
      const ok = repoFeature.setSuggestionStatus(id, dec, i.user.id);
      await i.reply({ content: ok ? `Suggestion #${id} marked as \`${dec}\`.` : `Failed to update #${id}.`, ephemeral: true });
      return;
    }

    await i.reply({ content: "Use `/repo weekly` or `/repo suggest <url>`.", ephemeral: true });
  });

  bot.registerCommand("quiz", async (i) => {
    const ansOpt = i.options.get("answer")?.value;
    const resetOpt = i.options.get("reset")?.value;
    const userId = i.user.id;
    const today = dayKeyInZone(Date.now(), config.core.timezone);

    if (resetOpt) {
      quizRepo.reset(userId);
      await i.reply({ content: "Your quiz score and streak have been reset.", ephemeral: true });
      return;
    }

    const card = quizCardFor(QUIZ_BANK, userId, today);
    if (!card) {
      await i.reply({ content: "No quiz question available today.", ephemeral: true });
      return;
    }

    const userState = quizRepo.get(userId);

    if (ansOpt) {
      const res = gradeQuiz(card.question, String(ansOpt));
      const nextProgress = applyQuizAnswer(userState, res.correct);
      quizRepo.recordAnswer(userId, card.question.id, res.correct, nextProgress);

      const msg = res.correct
        ? `🎉 **Correct!**\n\n${card.question.explanation}\n\n**Streak:** ${nextProgress.streak} (Best: ${nextProgress.bestStreak}) · **Score:** ${nextProgress.score}`
        : `❌ **Not quite.**\nCorrect answer: **${card.labels[card.question.answer]}** (${card.question.options[card.question.answer]})\n\n${card.question.explanation}\n\n**Streak:** 0 · **Score:** ${nextProgress.score}`;
      await i.reply({ content: msg, ephemeral: true });

      // Optional rephrasing of the curated explanation. Sent as a follow-up so
      // the grade and the explanation are never delayed by the model.
      if (llm.featureEnabled("quiz.explain")) {
        void (async () => {
          const alt = await llm.complete(
            toRequest(
              promptQuizExplanation({
                category: card.question.category,
                prompt: card.question.prompt,
                correctOption: card.question.options[card.question.answer] ?? "",
                curatedExplanation: card.question.explanation,
              }),
            ),
          );
          if (alt) {
            await i.followUp({ content: `💡 ${alt}`, ephemeral: true }).catch(() => {});
          }
        })();
      }
      return;
    }

    // Display question
    const optionsText = card.question.options.map((opt, idx) => `**${card.labels[idx]}**: ${opt}`).join("\n");
    await i.reply({
      content:
        `🧠 **Daily Informatics Quiz (${card.question.category}):**\n\n` +
        `${card.question.prompt}\n\n` +
        `${optionsText}\n\n` +
        `*Answer with \`/quiz answer:<A/B/C/D>\`.*`,
      ephemeral: true,
    });
  });

  bot.registerCommand("convert", async (i) => {
    const exprOpt = i.options.get("expression")?.value;
    const expr = String(exprOpt ?? "");
    const parsed = parseConversion(expr);
    if (!parsed) {
      await i.reply({ content: "Could not parse expression. Example: `512mb to gb`, `100km in mi`, `98.6f to c`.", ephemeral: true });
      return;
    }
    try {
      const res = convert(parsed.value, parsed.from, parsed.to);
      await i.reply({
        content: `📐 **Conversion:** \`${parsed.value} ${parsed.from}\` = **${formatNumber(res.result)} ${res.to}** (${res.label})`,
        ephemeral: true,
      });
    } catch (err) {
      await i.reply({ content: `Conversion error: ${err instanceof Error ? err.message : String(err)}`, ephemeral: true });
    }
  });

  bot.registerCommand("gpa", async (i) => {
    const entOpt = i.options.get("entries")?.value;
    const raw = String(entOpt ?? "").trim();
    const parts = raw.split(/\s+/);
    const inputs: Array<{ grade: string; credits: number }> = [];
    for (const p of parts) {
      const [g, c] = p.split(":");
      if (g && c) {
        inputs.push({ grade: g, credits: parseFloat(c) });
      }
    }
    const res = computeGpa(inputs);
    if (res.totalCredits === 0) {
      await i.reply({ content: "No valid `grade:credits` pairs provided. Example: `A:3 B+:4 C:2`.", ephemeral: true });
      return;
    }
    await i.reply({
      content:
        `🎓 **GPA Calculation:**\n` +
        `• **GPA:** **${res.gpa.toFixed(2)}** / 4.00\n` +
        `• **Credits:** ${res.totalCredits}\n` +
        (res.invalid.length > 0 ? `• **Ignored invalid entries:** \`${res.invalid.join(", ")}\`` : ""),
      ephemeral: true,
    });
  });

  bot.registerCommand("daily", async (i) => {
    const postOpt = i.options.get("post")?.value === true;
    const line = dailyLineFor(DAILY_LINES, config.core.timezone, Date.now());
    if (!line) {
      await i.reply({ content: "No daily note available.", ephemeral: true });
      return;
    }
    const msg = `💡 **Daily Engineering Note:**\n> "${line.text}"\n— *${line.source}*`;

    if (postOpt) {
      if (!checkAdmin(i.user.id)) {
        await i.reply({ content: "Posting to channel is restricted to admins.", ephemeral: true });
        return;
      }
      const announcementCh = channelSettings.resolve("announcement");
      if (!announcementCh) {
        await i.reply({
          content: "No announcement channel is configured. Set INFY_ANNOUNCEMENT_CHANNEL_ID or use `/settings channel announcement`.",
          ephemeral: true,
        });
        return;
      }
      const sent = await publisherSender.send(announcementCh, { content: msg });
      if (sent.ok) {
        await i.reply({ content: "Posted to the announcement channel.", ephemeral: true });
      } else if (sent.skipped) {
        await i.reply({ content: `Not delivered: ${sent.skipped}.`, ephemeral: true });
      } else {
        await i.reply({ content: `Post failed: ${sent.error ?? "unknown error"}.`, ephemeral: true });
      }
      return;
    }

    await i.reply({ content: msg, ephemeral: true });
  });

  bot.registerCommand("bug", async (i) => {
    const sub = i.options.data[0]?.name ?? "report";
    const subOptions = i.options.data[0]?.options ?? [];

    if (sub === "list") {
      if (!checkAdmin(i.user.id)) {
        await i.reply({ content: "This subcommand is restricted to bot administrators.", ephemeral: true });
        return;
      }
      const statusOpt = String(subOptions.find((o) => o.name === "status")?.value ?? "open");
      const limit = Number(subOptions.find((o) => o.name === "limit")?.value ?? 10);
      const rows = bugRepo.list(statusOpt === "all" ? "all" : "open", limit);
      if (rows.length === 0) {
        await i.reply({ content: "The bug queue is empty.", ephemeral: true });
        return;
      }
      const lines = rows.map((row) => {
        const age = `<t:${Math.floor(row.createdMs / 1000)}:R>`;
        const hint = row.severityHint ? `\n    ↳ _${clamp(row.severityHint, 160)}_` : "";
        return (
          `**#${row.id}** \`${row.severity}\` · ${row.status} · ${age} · ${sanitizeMentionText(row.reporterTag)}` +
          `${row.command ? ` · \`${row.command}\`` : ""}\n    ${clamp(sanitizeMentionText(row.body), 220)}${hint}`
        );
      });
      await i.reply({
        content: clamp(`**Bug queue (${rows.length}):**\n\n${lines.join("\n\n")}`, 1_900),
        ephemeral: true,
      });
      return;
    }

    if (sub === "close") {
      if (!checkAdmin(i.user.id)) {
        await i.reply({ content: "This subcommand is restricted to bot administrators.", ephemeral: true });
        return;
      }
      const id = Number(subOptions.find((o) => o.name === "id")?.value ?? 0);
      const as = String(subOptions.find((o) => o.name === "as")?.value ?? "resolved");
      const noteOpt = subOptions.find((o) => o.name === "note")?.value;
      if (!Number.isInteger(id) || id <= 0) {
        await i.reply({ content: "Provide a valid report id.", ephemeral: true });
        return;
      }
      const report = bugRepo.get(id);
      if (!report) {
        await i.reply({ content: `No bug report #${id}.`, ephemeral: true });
        return;
      }
      const status = as === "wontfix" ? "wontfix" : "resolved";
      const ok = bugRepo.setStatus(id, status, noteOpt ? clamp(String(noteOpt), 400) : null);
      await i.reply({
        content: ok ? `Bug #${id} marked \`${status}\`.` : `Failed to update #${id}.`,
        ephemeral: true,
      });
      return;
    }

    // Default: report
    const body = String(subOptions.find((o) => o.name === "body")?.value ?? "");
    const cmd = String(subOptions.find((o) => o.name === "command")?.value ?? "");
    const sev = String(subOptions.find((o) => o.name === "severity")?.value ?? "normal");

    const id = bugRepo.open({
      reporterId: i.user.id,
      reporterTag: i.user.tag,
      command: cmd,
      severity: sev,
      body,
    });

    await i.reply({
      content: `🐛 Yatta! Bug report **#${id}** recorded. Thank you for helping improve Infy-chan!`,
      ephemeral: true,
    });

    // Advisory triage hint, generated off the critical path and never allowed to
    // change the reporter's chosen severity.
    if (llm.featureEnabled("bug.severity")) {
      void (async () => {
        const hint = await llm.complete(
          toRequest(promptBugSeverity({ body, command: cmd, reportedSeverity: sev }), { maxChars: 120 }),
        );
        if (hint) bugRepo.setSeverityHint(id, hint);
      })();
    }
  });

  bot.registerCommand("settings", async (i) => {
    if (!checkAdmin(i.user.id)) {
      await i.reply({ content: "This command is restricted to bot administrators.", ephemeral: true });
      return;
    }
    const sub = i.options.data[0]?.name ?? "show";
    const subOptions = i.options.data[0]?.options ?? [];

    if (sub === "show") {
      const lines = channelSettings.describeAll().map((entry) => {
        const id = entry.channelId ? `\`${entry.channelId}\`` : "**unset**";
        const note =
          entry.source === "runtime"
            ? "runtime override (`/settings reset` to clear)"
            : entry.source === "env"
              ? `env (${entry.envName})`
              : entry.source === "fallback"
                ? `fallback to alerts (${entry.envName} unset)`
                : `nothing configured (${entry.envName})`;
        return `• **${entry.target}** → ${id} — ${note}`;
      });
      await i.reply({ content: `**Channel routing:**\n${lines.join("\n")}`, ephemeral: true });
      return;
    }

    const targetOpt = String(subOptions.find((o) => o.name === "target")?.value ?? "");
    const targets = CHANNEL_TARGETS;
    if (!targets.includes(targetOpt as ChannelTarget)) {
      await i.reply({ content: "Unknown channel target.", ephemeral: true });
      return;
    }
    const target = targetOpt as ChannelTarget;

    if (sub === "reset") {
      const resolved = channelSettings.reset(target, i.user.id);
      await i.reply({
        content: resolved.channelId
          ? `Reset **${target}** → \`${resolved.channelId}\` (${resolved.source}).`
          : `Reset **${target}**; nothing is configured for it now.`,
        ephemeral: true,
      });
      return;
    }

    const channel = i.options.getChannel("channel", true);
    if (!channel || !("send" in channel) || typeof (channel as { send?: unknown }).send !== "function") {
      await i.reply({ content: "That channel cannot receive messages from the bot.", ephemeral: true });
      return;
    }
    // Verify the bot can actually see it before persisting: a silently wrong id
    // is worse than refusing the change.
    try {
      const fetched = await bot.client.channels.fetch(channel.id);
      if (!fetched || !("send" in fetched)) {
        await i.reply({ content: "I cannot see that channel. Invite me or pick another one.", ephemeral: true });
        return;
      }
    } catch (error) {
      await i.reply({
        content: `I could not resolve that channel: ${error instanceof Error ? error.message : String(error)}`,
        ephemeral: true,
      });
      return;
    }
    const resolved = channelSettings.set(target, channel.id, i.user.id);
    await i.reply({
      content: `**${resolved.target}** now points at <#${resolved.channelId}> (runtime override; effective immediately).`,
      ephemeral: true,
    });
  });

  bot.registerCommand("announce", async (i) => {
    if (!checkAdmin(i.user.id)) {
      await i.reply({ content: "This command is restricted to bot administrators.", ephemeral: true });
      return;
    }
    const raw = String(i.options.get("message")?.value ?? "").trim();
    if (raw.length === 0) {
      await i.reply({ content: "Provide announcement text.", ephemeral: true });
      return;
    }
    const targetOpt = String(i.options.get("target")?.value ?? "announcement");
    const targets = CHANNEL_TARGETS;
    const target = (targets.includes(targetOpt as ChannelTarget) ? targetOpt : "announcement") as ChannelTarget;
    const channelId = channelSettings.resolve(target);
    if (!channelId) {
      await i.reply({ content: `No channel is configured for **${target}**.`, ephemeral: true });
      return;
    }
    const pingRole = i.options.get("ping_role")?.value === true;
    // The body is sanitised, so an announcement that literally contains
    // "@everyone" cannot ping. The only ping available is the configured
    // outage role, and only when explicitly requested.
    const content = sanitizeProse(raw, 1_900);
    const result = await publisherSender.send(channelId, {
      content,
      mentionRoleId: pingRole ? (config.core.outageRoleId ?? null) : null,
    });
    if (result.ok) {
      await i.reply({ content: `Announcement posted to <#${channelId}>.`, ephemeral: true });
      return;
    }
    await i.reply({
      content: result.skipped
        ? `Announcement not delivered: ${result.skipped}.`
        : `Announcement failed: ${result.error ?? "unknown error"}.`,
      ephemeral: true,
    });
  });

  bot.registerCommand("itk-watch", async (i) => {
    const sub = i.options.data[0]?.name ?? "show";
    const subOptions = i.options.data[0]?.options ?? [];

    if (sub === "show") {
      const query = String(subOptions.find((o) => o.name === "host")?.value ?? "");
      const rows = query ? siteWatch.find(query) : siteWatch.overview().rows;
      if (rows.length === 0) {
        await i.reply({
          content: query
            ? `No watched host matches \`${query}\`.`
            : "No ITK hosts are configured for live probing.",
          ephemeral: true,
        });
        return;
      }
      const overview = siteWatch.overview();
      const lines = rows.map((row) => {
        const latency = row.lastLatencyMs !== null ? ` · ${row.lastLatencyMs}ms` : "";
        const code = row.lastStatusCode !== null ? ` · HTTP ${row.lastStatusCode}` : "";
        const checked = row.lastCheckedMs !== null ? ` · <t:${Math.floor(row.lastCheckedMs / 1000)}:R>` : "";
        const pending =
          row.pendingStatus && row.pendingStatus !== row.confirmedStatus ? ` _(confirming ${row.pendingStatus})_` : "";
        return `${statusEmoji(row.confirmedStatus)} **${row.host}** — \`${row.confirmedStatus}\`${code}${latency}${checked}${pending}`;
      });
      const footer =
        `\n\n_Probed every ${Math.round(config.core.itkWatchIntervalMs / 60_000)}m · ` +
        `${overview.lastPollMs ? `last cycle <t:${Math.floor(overview.lastPollMs / 1000)}:R>` : "no cycle yet"}` +
        `${overview.channelId ? ` · posting to <#${overview.channelId}>` : " · no channel configured"}` +
        `${overview.stale ? " · STALE" : ""}_`;
      await i.reply({ content: clamp(`${lines.join("\n")}${footer}`, 1_900), ephemeral: true });
      return;
    }

    if (sub === "history") {
      const host = String(subOptions.find((o) => o.name === "host")?.value ?? "").trim().toLowerCase();
      const limit = Number(subOptions.find((o) => o.name === "limit")?.value ?? 10);
      const events = siteWatch.history(host, limit);
      if (events.length === 0) {
        await i.reply({ content: `No confirmed transitions recorded for \`${host}\`.`, ephemeral: true });
        return;
      }
      const lines = events.map(
        (event) =>
          `• <t:${Math.floor(event.confirmedAtMs / 1000)}:R>: \`${event.fromStatus}\` → \`${event.toStatus}\` (${event.reason || "no reason"})`,
      );
      await i.reply({ content: `**History for ${host}:**\n${lines.join("\n")}`, ephemeral: true });
      return;
    }

    if (!checkAdmin(i.user.id)) {
      await i.reply({ content: "This subcommand is restricted to bot administrators.", ephemeral: true });
      return;
    }

    if (sub === "add") {
      const host = String(subOptions.find((o) => o.name === "host")?.value ?? "");
      const result = siteWatch.addHost(host, i.user.id);
      await i.reply({ content: result.message, ephemeral: true });
      return;
    }

    const host = String(subOptions.find((o) => o.name === "host")?.value ?? "");
    const result = siteWatch.removeHost(host, i.user.id);
    await i.reply({ content: result.message, ephemeral: true });
  });

  bot.registerCommand("rag", async (i) => {
    const sub = i.options.data[0]?.name ?? "list";
    const subOptions = i.options.data[0]?.options ?? [];

    if (!rag) {
      await i.reply({
        content: "RAG is not enabled. Set INFY_RAG_ENABLED=true and INFY_WEB_SEARCH_ENABLED=true, then restart.",
        ephemeral: true,
      });
      return;
    }

    if (sub === "list") {
      const docs = rag.documentCount() > 0 ? ragRepo!.listDocuments() : [];
      if (docs.length === 0) {
        await i.reply({ content: "No documents indexed in the RAG store yet.", ephemeral: true });
        return;
      }
      const lines = docs
        .map((d) => `• <${d.url}> — ${d.title || "(no title)"} (indexed <t:${Math.floor(d.fetchedMs / 1000)}:R>)`)
        .join("\n");
      await i.reply({ content: `**Indexed RAG documents (${docs.length}):**\n${clamp(lines, 1_900)}`, ephemeral: true });
      return;
    }

    if (!checkAdmin(i.user.id)) {
      await i.reply({ content: "This subcommand is restricted to bot administrators.", ephemeral: true });
      return;
    }

    if (sub === "add") {
      const url = String(subOptions.find((o) => o.name === "url")?.value ?? "").trim();
      if (!url) {
        await i.reply({ content: "Please provide a URL.", ephemeral: true });
        return;
      }
      await i.deferReply({ ephemeral: true });
      try {
        const result = await rag.ingestUrl(url);
        if (!result) {
          await i.editReply({ content: `Could not crawl and index \`${url}\`. The page may be unreachable or have no extractable text.` });
          return;
        }
        await i.editReply({
          content: `Indexed \`<${result.url}>\` (${result.chunks} chunks, title: "${result.title}").`,
        });
      } catch (error) {
        await i.editReply({
          content: `RAG ingest failed: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
      return;
    }

    if (sub === "search") {
      const query = String(subOptions.find((o) => o.name === "query")?.value ?? "").trim();
      if (!query) {
        await i.reply({ content: "Please provide a search query.", ephemeral: true });
        return;
      }
      const results = rag.search(query);
      if (results.length === 0) {
        await i.reply({ content: `No indexed pages match \`${query}\`.`, ephemeral: true });
        return;
      }
      const lines = results
        .map((r) => `• [${r.chunkIndex}] <${r.url}> (rank ${r.rank.toFixed(2)}): ${clamp(r.content, 200)}`)
        .join("\n");
      await i.reply({ content: `**RAG results for "${query}" (${results.length}):**\n${clamp(lines, 1_900)}`, ephemeral: true });
      return;
    }

    if (sub === "remove") {
      const url = String(subOptions.find((o) => o.name === "url")?.value ?? "").trim();
      if (!url) {
        await i.reply({ content: "Please provide a URL.", ephemeral: true });
        return;
      }
      const removed = ragRepo!.removeDocument(url);
      await i.reply({ content: removed ? `Removed \`<${url}>\` from the RAG index.` : `URL \`<${url}>\` was not in the index.`, ephemeral: true });
      return;
    }

    await i.reply({ content: `Unknown rag subcommand \`${sub}\`. Use add, search, list, or remove.`, ephemeral: true });
  });

  // Background Scheduler
  const jobs = buildJobs({
    statusPoll: async () => {
      await statusFeature.pollOnce("scheduled-interval");
    },
    statusNextDelay: () => null,
    itkPoll: async () => {
      const result = await siteWatch.pollOnce("scheduled-interval");
      if (!result.ok) logger.warn("itk watch cycle failed", { error: result.error });
    },
    itkNextDelay: () => siteWatch.nextDelayOverride(),
    securitySync: async () => {
      await securityFeature.sync();
    },
    securityDigest: async () => {
      const secCh = channelSettings.resolve("security");
      if (secCh) await publishSecurityDigest(secCh, "🛡️ **Security Radar Scheduled Digest:**");
    },
    repoWeekly: async () => {
      await repoFeature.publishWeekly();
    },
    dailyPost: async () => {
      const announcementCh = channelSettings.resolve("announcement");
      const line = dailyLineFor(DAILY_LINES, config.core.timezone, Date.now());
      if (announcementCh && line) {
        await publisherSender.send(announcementCh, {
          content: `💡 **Daily Engineering Note:**\n> "${line.text}"\n— *${line.source}*`,
        });
      }
    },
    timings: {
      statusPollIntervalMs: config.core.statusPollIntervalMs,
      itkIntervalMs: config.core.itkWatchIntervalMs,
      securityPollIntervalMs: config.core.securityPollIntervalMs,
      securityDigestTimes: config.core.securityDigestTimes,
      repoTimes: [config.core.repoTime],
      dailyTimes: [config.core.dailyTime],
    },
    enabled: {
      status: true,
      // Kept on even with no configured hosts so an admin can add one at runtime
      // (`/itk-watch add`) and have it picked up on the next cycle.
      itk: config.core.itkWatchEnabled,
      security: config.core.securityEnabled,
      repo: config.core.repoEnabled,
      daily: config.core.dailyEnabled,
    },
  });

  const scheduler = new Scheduler({
    jobs,
    timezone: config.core.timezone,
    logger,
  });

  // Slash Command Registration
  logger.info("registering slash commands", {
    guilds: discordConfig.guildIds.length > 0 ? discordConfig.guildIds : "global",
  });
  try {
    await registerSlashCommands(discordConfig, logger);
  } catch (error) {
    logger.error("failed registering slash commands", { error: String(error) });
  }

  // Connect Discord Client
  await bot.connect();
  logger.info("discord client connected");

  // Run initial poll cycle and discovery
  void statusFeature.pollOnce("startup");
  if (config.core.itkWatchEnabled) void siteWatch.pollOnce("startup");
  void discovery.syncCertTransparency().catch((e) => logger.warn("startup discovery failed", { err: String(e) }));

  if (config.core.schedulerEnabled) {
    scheduler.start();
  } else {
    logger.info("scheduler disabled via config");
  }

  // Graceful shutdown
  const shutdown = async () => {
    logger.info("shutdown signal received");
    scheduler.stop();
    voiceService?.destroy();
    await rvcService?.dispose();
    await bot.disconnect();
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((error) => {
  console.error("fatal:", error);
  process.exit(1);
});
