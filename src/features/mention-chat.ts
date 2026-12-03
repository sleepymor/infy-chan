/**
 * Opt-in mention replies.
 *
 * This is the only place the bot ever reads message text. It is deliberately
 * narrow:
 *  - the bot must be directly @mentioned or the message must be a reply to the bot
 *  - only the configured guild is considered
 *  - one reply per user per cooldown window
 *  - context is capped to today's latest N messages in that channel
 *  - nothing is stored; the transcript exists only for the duration of the call
 *  - the model's answer is advisory prose; a deterministic message is sent when
 *    the local model is off or unavailable
 *
 * Requires the privileged Message Content intent in the Discord Developer Portal.
 * Without it `DiscordBot` falls back to slash-only mode and this handler is never
 * registered.
 */

import type { Client, Message, TextBasedChannel } from "discord.js";

import type { LlmClient } from "../services/llm.ts";
import { promptMentionReply, toRequest } from "../services/llm-prompts.ts";
import type { WebEvidence, WebResearchService } from "../services/web-research.ts";
import type { RagContext, RagService } from "../services/rag.ts";
import { detectWebIntent, parseSearchMarker } from "../services/web-intent.ts";
import type { WebIntent } from "../services/web-intent.ts";
import { PERSONA } from "../data/persona.ts";
import { clamp, sanitizeProse } from "../utils/format.ts";
import { startOfDayInZone } from "../utils/time.ts";
import type { Logger } from "../utils/logger.ts";

export interface MentionContextItem {
  id: string;
  author: string;
  content: string;
  createdTimestamp: number;
  system?: boolean;
  /** Bot/webhook messages are excluded: a small model tends to copy them. */
  bot?: boolean;
}

export interface MentionChatWebOptions {
  research: WebResearchService;
  /** Use recency/currentness detection, not only explicit commands and URLs. */
  auto: boolean;
  /** Allow the model to emit `SEARCH: query` for ambiguous questions. */
  modelInitiated: boolean;
}

export interface MentionChatOptions {
  client: Client;
  llm: LlmClient;
  logger: Logger;
  timezone: string;
  guildId?: string | undefined;
  /** Allowlist of guilds for mention replies. Empty/undefined = every guild. */
  guildIds?: string[] | undefined;
  cooldownMs: number;
  contextCount: number;
  maxChars: number;
  timeoutMs: number;
  /** Optional conversational tone for model replies. */
  style?: "neutral" | "mesugaki" | undefined;
  web?: MentionChatWebOptions | undefined;
  /** Optional RAG service for retrieval-augmented mention answers. */
  rag?: RagService | undefined;
  /** Optional voice sink; called after a text reply is sent. Never awaited by the reply path. */
  speak?: ((text: string, message: Message) => void | Promise<void>) | undefined;
  nowMs?: (() => number) | undefined;
}

const TYPING_REFRESH_MS = 8_000;
const MAX_CONTEXT_SCAN = 50;
const MAX_NAME_CHARS = 60;
const MAX_QUESTION_CHARS = 600;

const FALLBACK_DISABLED =
  "Ehehe... Infy-chan's local model is turned off, so I can't answer that. Try `/help` to see what I can do!";
const FALLBACK_UNAVAILABLE =
  "Hmm, Infy-chan can't reach its local model right now. Try again in a minute; `/help` still works.";
const FALLBACK_WEB_UNAVAILABLE =
  "I tried checking the web, but DuckDuckGo and Crawl-api didn't answer. I won't guess at current info. Try again later?";
const FALLBACK_WEB_NO_RESULTS =
  "I checked the web but didn't find anything useful for that question. Try rephrasing it?";
const FALLBACK_WEB_SUMMARY =
  "I found some sources but can't summarize them right now.";

const HELP_REPLY =
  "Here's what I can do:\n" +
  "• `/help` — list all commands\n" +
  "• `/status` — live ITK service health\n" +
  "• `/security` — latest security report\n" +
  "• `/repo` — this week's GitHub picks\n" +
  "• `/quiz` — practice questions\n" +
  "• `/about` — who I am and my limits\n" +
  "For anything else, mention me with a question! I can also check the web for up-to-date info if needed.";

const ABOUT_REPLY =
  `I'm ${PERSONA.name}, a cheerful ITK Informatics community bot. I'm rule-based, with a small local model for optional replies — not a human or hosted AI. Try \`/help\` to see what I can do!`;

const GREETING_REPLY = "Hi! How can Infy-chan help you today?";

/** Neither a rating nor a sales pitch: ITK questions get facts, not opinions. */
const ITK_OPINION_REPLY =
  "I don't give ratings or praise about campus stuff. If you want, I can help check official ITK facts or compare study programs.";

/**
 * Deterministic path for facts the tiny model gets wrong or must not guess:
 * identity, ITK, informatics, and exact command words. Everything else goes to
 * the model so replies stay conversational.
 */
export function deterministicMentionReply(question: string): string | null {
  const q = question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s?]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (/\b(who are you|what are you|siapa kamu|siapa sih kamu|tentang kamu|about you)\b/.test(q)) {
    return ABOUT_REPLY;
  }
  // Opinion bait about the campus ("ITK bagus nggak?") gets a neutral answer,
  // not a rating: the bot must never sound like a promoter.
  if (
    /\b(itk|kampus|kampusnya|kampus ku|kampusku|campus)\b/.test(q) &&
    /\b(bagus|terbaik|keren|hebat|jelek|worth|recommended|rekomen|rekomendasi|suka|bangga|favorit|terfavorit|great|good|bad|best|awesome|terrible|suck|love|recommend|worth it|favorite|proud|terrible|horrible|amazing)\b/.test(q)
  ) {
    return ITK_OPINION_REPLY;
  }
  // A bare greeting is cheaper and more predictable than the tiny model.
  const greetingOnly = q
    .replace(
      /\b(halo|hallo|hai|hi|hey|hei|hello|morning|afternoon|evening|yo|sup|pagi|siang|sore|malam|tes|test|infy|chan|min|kak|bang|dong|ya|yah|nih)\b/g,
      " ",
    )
    .replace(/[?\s]+/g, "")
    .trim();
  if (greetingOnly.length === 0 && /^(halo|hallo|hai|hi|hey|hei|hello|morning|afternoon|evening|yo|sup|pagi|siang|sore|malam|tes|test)\b/.test(q)) {
    return GREETING_REPLY;
  }
  if (/\b(what is itk|itk itu apa)\b/.test(q)) {
    return "ITK stands for Institut Teknologi Kalimantan, a public university in Balikpapan, Indonesia. Informatics is one of its study programs.";
  }
  if (/\b(what is informatics|informatika itu apa)\b/.test(q)) {
    return "Informatics is the science of computing systems, software, algorithms, and how people use them. It covers programming, data, and system design.";
  }
  if (q === "help" || q === "bantuan") return HELP_REPLY;

  const words = q.split(" ").filter(Boolean);
  if (words.length === 1) {
    const commandHints: Record<string, string> = {
      status: "Try `/status` for live ITK service health.",
      ping: "Try `/ping` for a quick health check.",
      security: "Try `/security` for the latest security report.",
      repo: "Try `/repo` for this week's GitHub picks.",
      quiz: "Try `/quiz` to start practice questions.",
      about: "Try `/about` to see who I am and my limits.",
    };
    const hint = commandHints[words[0]!];
    if (hint) return hint;
  }

  return null;
}

/** Remove every direct mention of `botId` from the message text. */
export function stripMention(content: string, botId: string): string {
  return content
    .replace(new RegExp(`<@!?${botId}>`, "g"), " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Keep only messages from today that carry text, oldest first, capped to the
 * latest `limit`. Content is sanitised so a message cannot smuggle a live
 * mention (or @everyone) into the model prompt.
 */
export function collectMentionContext(
  items: readonly MentionContextItem[],
  sinceMs: number,
  limit: number,
): MentionContextItem[] {
  if (limit <= 0) return [];
  return items
    .filter((item) => !item.system && !item.bot && item.createdTimestamp >= sinceMs)
    .map((item) => ({
      id: item.id,
      author: sanitizeProse(item.author, MAX_NAME_CHARS) || "unknown",
      content: sanitizeProse(neutraliseMentions(item.content), 240),
      createdTimestamp: item.createdTimestamp,
    }))
    .filter((item) => item.content.length > 0)
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .slice(-limit);
}

/** Replace raw Discord mention tokens with words so the model cannot echo IDs. */
function neutraliseMentions(text: string): string {
  return text
    .replace(/<@!?\d+>/g, "@user")
    .replace(/<@&\d+>/g, "@role")
    .replace(/<#\d+>/g, "#channel");
}

/** Deterministic source footer; the model should not be trusted to reproduce URLs. */
function sourceFooter(evidence: WebEvidence): string {
  const urls: string[] = [];
  const add = (url: string): void => {
    if (url.length > 0 && !urls.includes(url)) urls.push(url);
  };
  if (evidence.page) add(evidence.page.url);
  for (const result of evidence.results) add(result.url);
  return `Sources: ${urls.slice(0, 3).map((url) => `<${url}>`).join(" · ")}`;
}

/**
 * Remove every raw URL from a web-grounded answer. The only URLs users should
 * see are the ones in the deterministic footer; a small model will otherwise
 * confidently invent a plausible-looking link. Markdown links keep their label.
 */
function stripRawUrls(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/gi, "$1")
    .replace(/https?:\/\/[^\s<>()]+/gi, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Drop a model-authored Sources section; the deterministic footer replaces it. */
function stripModelSources(text: string): string {
  return text
    .replace(/(?:^|\n)\s*(?:-{3,}\s*\n\s*)?(?:\*\*)?Sources(?:\*\*)?\s*:\s*[\s\S]*$/i, "")
    .trim();
}

export class MentionChatFeature {
  private readonly client: Client;
  private readonly llm: LlmClient;
  private readonly log: Logger;
  private readonly options: MentionChatOptions;
  private readonly allowedGuildIds: ReadonlySet<string> | undefined;
  private readonly nowMs: () => number;
  private readonly lastReplyAt = new Map<string, number>();
  private readonly handledMessageIds = new Set<string>();

  constructor(options: MentionChatOptions) {
    this.options = options;
    this.client = options.client;
    this.llm = options.llm;
    this.log = options.logger.child({ component: "mention-chat" });
    this.nowMs = options.nowMs ?? (() => Date.now());
    const guildIds =
      options.guildIds && options.guildIds.length > 0
        ? options.guildIds
        : options.guildId
          ? [options.guildId]
          : [];
    this.allowedGuildIds = guildIds.length > 0 ? new Set(guildIds) : undefined;
  }

  /** Never throws; Discord message handlers run detached from any request. */
  async handle(message: Message): Promise<void> {
    try {
      await this.run(message);
    } catch (error) {
      this.log.warn("mention reply failed", {
        channel: message.channelId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async run(message: Message): Promise<void> {
    if (!message.inGuild() || message.author.bot) return;
    if (this.allowedGuildIds && (!message.guildId || !this.allowedGuildIds.has(message.guildId))) return;

    const me = this.client.user;
    if (!me) return;

    const directMention = message.mentions.users.has(me.id);
    const repliedUser = message.mentions.repliedUser;
    let referenced: Message | null = null;
    if (message.reference?.messageId && (directMention || repliedUser?.id === me.id || !repliedUser)) {
      referenced = await message.fetchReference().catch(() => null);
    }
    const repliedToMe = repliedUser?.id === me.id || referenced?.author.id === me.id;
    if (!directMention && !repliedToMe) return;

    // Discord can deliver the same event more than once across a reconnect.
    // Claim the message before any await so a duplicate cannot double-reply.
    if (!this.rememberMessage(message.id)) {
      this.log.debug("mention message already handled", { channel: message.channelId, message: message.id });
      return;
    }

    const channel = message.channel;

    const question = neutraliseMentions(stripMention(message.content, me.id)).slice(0, MAX_QUESTION_CHARS);
    const replyToContent =
      referenced?.content && referenced.content.trim().length > 0
        ? `${referenced.author.globalName ?? referenced.author.username}: ${sanitizeProse(
            neutraliseMentions(referenced.content),
            400,
          )}`
        : undefined;
    if (question.length === 0) {
      // A bare mention is a hint, not a question. Do not consume the cooldown:
      // users commonly mention the bot first and type the real question next.
      this.log.info("mention without question", {
        channel: message.channelId,
        user: message.author.id,
        contentLength: message.content.length,
      });
      await this.reply(message, "Haaai! Ask Infy-chan a question after the mention or reply, or try `/help`.");
      return;
    }

    const now = this.nowMs();
    if (!this.takeCooldown(message.author.id, now)) {
      this.log.debug("mention reply skipped", { reason: "cooldown", channel: message.channelId, user: message.author.id });
      return;
    }

    const quick = deterministicMentionReply(question);
    if (quick !== null) {
      await this.reply(message, quick);
      this.log.info("mention reply sent", {
        channel: message.channelId,
        user: message.author.id,
        model: false,
        deterministic: true,
        chars: quick.length,
      });
      return;
    }

    if (!this.llm.featureEnabled("chat.mention")) {
      await this.reply(message, FALLBACK_DISABLED);
      return;
    }

    // Discord shows "Infy-chan is typing..." until we send. Refresh while the
    // model works so a slow local inference stays visible instead of looking dead.
    const typing = setInterval(() => {
      void channel.sendTyping().catch(() => {});
    }, TYPING_REFRESH_MS);
    typing.unref();
    void channel.sendTyping().catch(() => {});

    try {
      const dayStart = startOfDayInZone(now, this.options.timezone);
      const context = await this.contextFor(channel, message, dayStart);
      const authorName =
        message.member?.displayName ?? message.author.globalName ?? message.author.username;
      const channelName =
        "name" in channel && typeof channel.name === "string" ? channel.name : "channel";
      const promptBase = {
        authorName: sanitizeProse(authorName, MAX_NAME_CHARS) || "user",
        channelName,
        question,
        replyTo: replyToContent,
        context: context.map((item) => `${item.author}: ${item.content}`),
        style: this.options.style,
      };

      const priorQuestion = context.length > 0 ? context[context.length - 1]?.content : undefined;
      const webIntent = this.options.web
        ? detectWebIntent(question, priorQuestion, { auto: this.options.web.auto })
        : null;
      if (webIntent) {
        await this.answerWithWeb(message, promptBase, webIntent);
        return;
      }

      const answer = await this.llm.complete(
        toRequest(
          promptMentionReply({
            ...promptBase,
            allowSearchMarker: this.options.web?.modelInitiated === true,
          }),
          {
            timeoutMs: this.options.timeoutMs,
            maxChars: this.options.maxChars,
            maxTokens: 768,
            temperature: 0.5,
          },
        ),
      );

      if (answer && this.options.web?.modelInitiated) {
        const searchQuery = parseSearchMarker(answer);
        if (searchQuery) {
          this.log.info("model requested web search", { queryLength: searchQuery.length });
          await this.answerWithWeb(message, promptBase, {
            kind: "search",
            query: searchQuery,
            reason: "explicit",
          });
          return;
        }
      }

      const content = answer ?? FALLBACK_UNAVAILABLE;
      await this.reply(message, content);
      this.log.info("mention reply sent", {
        channel: message.channelId,
        user: message.author.id,
        model: answer !== null,
        contextMessages: context.length,
        chars: content.length,
      });
    } finally {
      clearInterval(typing);
    }
  }

  /**
   * Run a search or scrape, then ask the model to answer from the evidence.
   * A failed lookup produces a deterministic refusal: the model must not fill
   * the gap with stale "current" facts.
   */
  private async answerWithWeb(
    message: Message,
    base: {
      authorName: string;
      channelName: string;
      question: string;
      replyTo?: string | undefined;
      context: readonly string[];
    },
    intent: WebIntent,
  ): Promise<void> {
    const web = this.options.web;
    if (!web) {
      await this.reply(message, "Web search is turned off right now.");
      return;
    }

    // Try RAG first: previously crawled pages stored in the local FTS5 index.
    // If the index has relevant chunks, answer from them without a fresh crawl.
    if (this.options.rag) {
      const searchText = intent.kind === "url" ? intent.url : intent.query;
      const ragContext = await this.options.rag.prepareContext(searchText);
      if (ragContext) {
        await this.answerWithRag(message, base, ragContext, intent);
        return;
      }
    }

    const started = Date.now();
    const evidence: WebEvidence | null =
      intent.kind === "url" ? await web.research.scrapeUrl(intent.url) : await web.research.research(intent.query);
    if (!evidence) {
      const fallback = intent.kind === "search" ? FALLBACK_WEB_UNAVAILABLE : FALLBACK_WEB_NO_RESULTS;
      await this.reply(message, fallback);
      this.log.info("web reply unavailable", {
        channel: message.channelId,
        user: message.author.id,
        trigger: intent.kind,
        results: 0,
        elapsedMs: Date.now() - started,
      });
      return;
    }

    const answer = await this.llm.complete(
      toRequest(
        promptMentionReply({
          ...base,
          web: evidence,
          allowSearchMarker: false,
        }),
        {
          timeoutMs: this.options.timeoutMs,
          maxChars: this.options.maxChars,
          maxTokens: 1_024,
          temperature: 0.4,
        },
      ),
    );

    const sources = sourceFooter(evidence);
    const withoutSources = answer ? stripModelSources(answer) : "";
    const grounded = withoutSources.length > 0 ? stripRawUrls(withoutSources) : "";
    const content = grounded.length > 0
      ? `${grounded}\n\n${sources}`
      : `${FALLBACK_WEB_SUMMARY}\n\n${sources}`;
    await this.reply(message, content, this.options.maxChars + 400);
    this.log.info("web reply sent", {
      channel: message.channelId,
      user: message.author.id,
      trigger: intent.kind,
      ...(intent.kind === "search" ? { reason: intent.reason } : {}),
      results: evidence.results.length,
      page: Boolean(evidence.page),
      model: answer !== null,
      removedSources: answer !== null && withoutSources.length !== answer.length,
      removedUrls: withoutSources.length > 0 && grounded.length !== withoutSources.length,
      elapsedMs: Date.now() - started,
      chars: content.length,
    });
  }

  /**
   * Answer from the local RAG index (crawl-api + SQLite FTS5) instead of a
   * fresh crawl. Used when the index already holds relevant pages.
   */
  private async answerWithRag(
    message: Message,
    base: {
      authorName: string;
      channelName: string;
      question: string;
      replyTo?: string | undefined;
      context: readonly string[];
    },
    ctx: RagContext,
    intent: WebIntent,
  ): Promise<void> {
    const started = Date.now();

    // Convert RagContext into the WebEvidence shape the prompt expects.
    const evidence: WebEvidence = {
      query: intent.kind === "url" ? intent.url : intent.query,
      searchedAtMs: Date.now(),
      results: ctx.sources.map((s) => ({
        title: s.title,
        url: s.url,
        snippet: "",
      })),
      page: ctx.chunks.length > 0 && ctx.chunks[0]
        ? {
            url: ctx.chunks[0].url,
            title: ctx.chunks[0].title,
            text: ctx.chunks.map((c) => c.content).join("\n\n---\n\n"),
          }
        : undefined,
    };

    const answer = await this.llm.complete(
      toRequest(
        promptMentionReply({
          ...base,
          web: evidence,
          allowSearchMarker: false,
        }),
        {
          timeoutMs: this.options.timeoutMs,
          maxChars: this.options.maxChars,
          maxTokens: 1_024,
          temperature: 0.4,
        },
      ),
    );

    const sources = `Sources: ${ctx.sources.map((s) => `<${s.url}>`).join(" · ")}`;
    const withoutSources = answer ? stripModelSources(answer) : "";
    const grounded = withoutSources.length > 0 ? stripRawUrls(withoutSources) : "";
    const content = grounded.length > 0
      ? `${grounded}\n\n${sources}`
      : `${FALLBACK_WEB_SUMMARY}\n\n${sources}`;
    await this.reply(message, content, this.options.maxChars + 400);
    this.log.info("rag reply sent", {
      channel: message.channelId,
      user: message.author.id,
      trigger: intent.kind,
      chunks: ctx.chunks.length,
      sources: ctx.sources.length,
      model: answer !== null,
      elapsedMs: Date.now() - started,
      chars: content.length,
    });
  }

  /**
   * Fetch recent channel history and keep today's latest N text messages.
   * Missing Read Message History simply degrades to question-only context.
   */
  private async contextFor(
    channel: TextBasedChannel,
    message: Message,
    dayStartMs: number,
  ): Promise<MentionContextItem[]> {
    try {
      const fetched = await channel.messages.fetch({
        limit: MAX_CONTEXT_SCAN,
        before: message.id,
      });
      const items: MentionContextItem[] = [...fetched.values()].map((entry) => ({
        id: entry.id,
        author: entry.member?.displayName ?? entry.author.globalName ?? entry.author.username,
        content: entry.content,
        createdTimestamp: entry.createdTimestamp,
        system: entry.system,
        bot: entry.author.bot,
      }));
      return collectMentionContext(items, dayStartMs, this.options.contextCount);
    } catch (error) {
      this.log.warn("could not fetch channel context; answering without it", {
        channel: channel.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private async reply(message: Message, text: string, maxChars = this.options.maxChars): Promise<void> {
    const clean = sanitizeProse(text, maxChars);
    if (clean.length === 0) return;
    await message.reply({
      content: clamp(clean, 1_900),
      allowedMentions: { parse: [], repliedUser: false },
    });
    if (this.options.speak) {
      void (async () => {
        try {
          await this.options.speak?.(clean, message);
        } catch (error) {
          this.log.warn("mention speech failed", {
            channel: message.channelId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })();
    }
  }

  private rememberMessage(id: string): boolean {
    if (this.handledMessageIds.has(id)) return false;
    this.handledMessageIds.add(id);
    if (this.handledMessageIds.size > 1_024) {
      const oldest = this.handledMessageIds.values().next().value;
      if (oldest !== undefined) this.handledMessageIds.delete(oldest);
    }
    return true;
  }

  private takeCooldown(userId: string, now: number): boolean {
    const last = this.lastReplyAt.get(userId) ?? 0;
    if (now - last < this.options.cooldownMs) return false;
    this.lastReplyAt.set(userId, now);

    if (this.lastReplyAt.size > 512) {
      const cutoff = now - Math.max(this.options.cooldownMs * 4, 60_000);
      for (const [id, at] of this.lastReplyAt) {
        if (at < cutoff) this.lastReplyAt.delete(id);
      }
      if (this.lastReplyAt.size > 512) this.lastReplyAt.clear();
    }
    return true;
  }
}
