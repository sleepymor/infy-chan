/**
 * Outbound Discord delivery, deliberately decoupled from discord.js.
 *
 * The alert/digest path is the part most likely to run unattended at 03:00 with
 * nobody watching, so it is written against a tiny structural interface
 * (`ChannelSender` / `SendableChannel`) rather than a live gateway client. That
 * makes the whole delivery pipeline — chunking, mention scoping, test mode,
 * buffering — unit-testable without connecting to Discord.
 *
 * Rules enforced here rather than at each call site:
 *  - Never mention @everyone/@here from message text. The only permitted
 *    mentions are an explicit role id passed by the caller (outage alerts) and
 *    `mentionEveryone`, which only the ITK recovery path can set. Both go
 *    through `allowedMentions`, so a role name or ping inside upstream text
 *    cannot leak a mention.
 *  - Message content is chunked under Discord's 2000-char cap.
 *  - At most 10 embeds per message (Discord's cap); extras roll into the next.
 *  - A missing/unreachable channel is a reported outcome, never a thrown error,
 *    so one bad channel cannot kill the scheduler loop.
 */

import { EmbedBuilder } from "discord.js";

import { chunkText } from "../utils/format.ts";
import type { Logger } from "../utils/logger.ts";

export interface OutgoingEmbedField {
  name: string;
  value: string;
  inline?: boolean | undefined;
}

export interface OutgoingEmbed {
  title?: string | undefined;
  description?: string | undefined;
  url?: string | undefined;
  color?: number | undefined;
  fields?: readonly OutgoingEmbedField[] | undefined;
  footerText?: string | undefined;
  timestampMs?: number | undefined;
}

export interface OutgoingPayload {
  content?: string | undefined;
  embeds?: readonly OutgoingEmbed[] | undefined;
  /** Role id to mention (outage alerts only). Never @everyone / @here. */
  mentionRoleId?: string | null | undefined;
  /**
   * Permission to render an `@everyone` ping. Default false and only ever set
   * by the ITK recovery path when `INFY_ANNOUNCE_EVERYONE=true`; message text
   * can never turn this on.
   */
  mentionEveryone?: boolean | undefined;
}

export interface SendOutcome {
  ok: boolean;
  /** Discord message id of the last chunk sent, when anything was sent. */
  messageId: string | null;
  /** Non-null when the send was deliberately skipped (test mode, no channel). */
  skipped: string | null;
  /** Non-null when the send was attempted and failed. */
  error: string | null;
}

export interface SendableChannel {
  send(options: {
    content?: string;
    embeds?: EmbedBuilder[];
    allowedMentions?: { parse?: Array<"roles" | "users" | "everyone">; roles?: string[]; users?: string[]; repliedUser?: boolean };
  }): Promise<{ id: string }>;
  messages?: {
    edit(
      messageId: string,
      options: {
        content?: string;
        embeds?: EmbedBuilder[];
        allowedMentions?: { parse?: Array<"roles" | "users" | "everyone">; roles?: string[]; users?: string[]; repliedUser?: boolean };
      },
    ): Promise<unknown>;
  };
}

export interface ChannelSender {
  send(channelId: string, payload: OutgoingPayload): Promise<SendOutcome>;
  /**
   * Edit a previously sent message in place. Used for the ITK live board so a
   * five-minute poll does not create a scroll of near-identical posts. A sender
   * that cannot edit reports an error rather than silently posting a new copy.
   */
  edit(channelId: string, messageId: string, payload: OutgoingPayload): Promise<SendOutcome>;
}

export const EMBED_COLORS = {
  green: 0x57_f2_87,
  red: 0xed_42_45,
  yellow: 0xfe_e7_5c,
  blurple: 0x58_65_f2,
  grey: 0x9f_a5_8d,
  orange: 0xeb_85_5a,
} as const;

const MAX_EMBEDS_PER_MESSAGE = 10;

type MentionOptions = {
  parse?: Array<"roles" | "users" | "everyone">;
  roles?: string[];
  users?: string[];
  repliedUser?: boolean;
};

/**
 * Build `allowedMentions` for one payload piece.
 *
 * `@everyone` requires `parse: ["everyone"]`; an explicit role list alone does
 * not render one. We therefore keep `parse` empty unless the flag is set, so a
 * model, README, or CVE description can never sneak a ping through.
 */
function mentionOptions(piece: OutgoingPayload): MentionOptions {
  const options: MentionOptions = {
    roles: piece.mentionRoleId ? [piece.mentionRoleId] : [],
    users: [],
    repliedUser: false,
  };
  if (piece.mentionEveryone) options.parse = ["everyone"];
  return options;
}

function toEmbedBuilder(embed: OutgoingEmbed): EmbedBuilder {
  const builder = new EmbedBuilder();
  if (embed.title !== undefined) builder.setTitle(embed.title);
  if (embed.description !== undefined) builder.setDescription(embed.description);
  if (embed.url !== undefined) builder.setURL(embed.url);
  if (embed.color !== undefined) builder.setColor(embed.color);
  if (embed.fields && embed.fields.length > 0) {
    builder.addFields(embed.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline ?? false })));
  }
  if (embed.footerText !== undefined) builder.setFooter({ text: embed.footerText });
  if (embed.timestampMs !== undefined) builder.setTimestamp(new Date(embed.timestampMs));
  return builder;
}

/** Split a payload into Discord-sized pieces. Pure; unit-tested. */
export function splitPayload(payload: OutgoingPayload): OutgoingPayload[] {
  const pieces: OutgoingPayload[] = [];
  const contentChunks = payload.content !== undefined && payload.content.length > 0 ? chunkText(payload.content) : [];
  const embedGroups: OutgoingEmbed[][] = [];
  const embeds = payload.embeds ?? [];
  for (let i = 0; i < embeds.length; i += MAX_EMBEDS_PER_MESSAGE) {
    embedGroups.push(embeds.slice(i, i + MAX_EMBEDS_PER_MESSAGE));
  }

  const rowCount = Math.max(contentChunks.length, embedGroups.length, 1);
  for (let i = 0; i < rowCount; i += 1) {
    const piece: OutgoingPayload = {};
    const content = contentChunks[i];
    if (content !== undefined) piece.content = content;
    const group = embedGroups[i];
    if (group !== undefined && group.length > 0) piece.embeds = group;
    // The role mention rides on the first piece only — one ping, not ten.
    if (i === 0 && payload.mentionRoleId) piece.mentionRoleId = payload.mentionRoleId;
    if (i === 0 && payload.mentionEveryone) piece.mentionEveryone = true;
    if (piece.content !== undefined || piece.embeds !== undefined || piece.mentionRoleId || piece.mentionEveryone) {
      pieces.push(piece);
    }
  }
  return pieces.length > 0 ? pieces : [];
}

export interface DiscordSenderOptions {
  /** Resolve a channel id to something sendable; null when missing/inaccessible. */
  resolve: (channelId: string) => Promise<SendableChannel | null>;
  logger: Logger;
}

export class DiscordChannelSender implements ChannelSender {
  private readonly resolve: DiscordSenderOptions["resolve"];
  private readonly log: Logger;

  constructor(options: DiscordSenderOptions) {
    this.resolve = options.resolve;
    this.log = options.logger.child({ component: "publisher" });
  }

  async send(channelId: string, payload: OutgoingPayload): Promise<SendOutcome> {
    let channel: SendableChannel | null;
    try {
      channel = await this.resolve(channelId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn("channel resolution threw", { channelId, error: message });
      return { ok: false, messageId: null, skipped: null, error: `channel lookup failed: ${message}` };
    }
    if (!channel) {
      return {
        ok: false,
        messageId: null,
        skipped: null,
        error: `channel ${channelId} is not visible to the bot (not a member, wrong id, or type unsupported)`,
      };
    }

    const pieces = splitPayload(payload);
    if (pieces.length === 0) {
      return { ok: false, messageId: null, skipped: "empty payload", error: null };
    }

    let lastId: string | null = null;
    for (const piece of pieces) {
      const options: Parameters<SendableChannel["send"]>[0] = {};
      if (piece.content !== undefined) options.content = piece.content;
      if (piece.embeds) options.embeds = piece.embeds.map(toEmbedBuilder);
      if (piece.mentionRoleId) {
        // The mention literal must appear in content to render; allowedMentions
        // below is what actually permits it. Everything else stays unmentioned.
        const mention = `<@&${piece.mentionRoleId}>`;
        options.content = options.content !== undefined ? `${mention} ${options.content}` : mention;
      }
      if (piece.mentionEveryone) {
        options.content = options.content !== undefined ? `@everyone ${options.content}` : "@everyone";
      }
      options.allowedMentions = mentionOptions(piece);
      try {
        const sent = await channel.send(options);
        lastId = String(sent.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log.warn("send failed", { channelId, error: message });
        return { ok: false, messageId: lastId, skipped: null, error: `send failed: ${message}` };
      }
    }
    return { ok: true, messageId: lastId, skipped: null, error: null };
  }

  async edit(channelId: string, messageId: string, payload: OutgoingPayload): Promise<SendOutcome> {
    let channel: SendableChannel | null;
    try {
      channel = await this.resolve(channelId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, messageId: null, skipped: null, error: `channel lookup failed: ${message}` };
    }
    if (!channel) {
      return {
        ok: false,
        messageId: null,
        skipped: null,
        error: `channel ${channelId} is not visible to the bot (not a member, wrong id, or type unsupported)`,
      };
    }
    if (!channel.messages?.edit) {
      return { ok: false, messageId: null, skipped: null, error: "channel does not support editing messages" };
    }

    const options: Parameters<NonNullable<SendableChannel["messages"]>["edit"]>[1] = {};
    if (payload.content !== undefined) options.content = payload.content;
    if (payload.embeds) options.embeds = payload.embeds.map(toEmbedBuilder);
    options.allowedMentions = mentionOptions(payload);
    try {
      await channel.messages.edit(messageId, options);
      return { ok: true, messageId, skipped: null, error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn("edit failed", { channelId, messageId, error: message });
      return { ok: false, messageId: null, skipped: null, error: `edit failed: ${message}` };
    }
  }
}

export interface BufferedSenderOptions {
  logger: Logger;
  /** Why the sends are buffered — surfaces in the log and in `/status` output. */
  reason: string;
}

/**
 * Sender that never touches Discord: records the payload and reports success.
 * Used for `INFY_TEST_MODE=true` so the full alert pipeline (state machine,
 * outbox, dedupe, formatting) can be exercised against production channels
 * without producing production noise.
 */
export class BufferedSender implements ChannelSender {
  readonly recorded: Array<{ channelId: string; payload: OutgoingPayload }> = [];
  private readonly log: Logger;
  private readonly reason: string;

  constructor(options: BufferedSenderOptions) {
    this.log = options.logger.child({ component: "publisher-buffered" });
    this.reason = options.reason;
  }

  async send(channelId: string, payload: OutgoingPayload): Promise<SendOutcome> {
    this.recorded.push({ channelId, payload });
    this.log.info("buffered send (not delivered to Discord)", {
      channelId,
      reason: this.reason,
      embeds: payload.embeds?.length ?? 0,
      contentLength: payload.content?.length ?? 0,
    });
    return { ok: true, messageId: null, skipped: this.reason, error: null };
  }

  async edit(channelId: string, messageId: string, payload: OutgoingPayload): Promise<SendOutcome> {
    this.recorded.push({ channelId, payload });
    this.log.info("buffered edit (not delivered to Discord)", {
      channelId,
      messageId,
      reason: this.reason,
      embeds: payload.embeds?.length ?? 0,
    });
    return { ok: true, messageId, skipped: this.reason, error: null };
  }
}

/** Refuses everything; used when a feature has no channel configured. */
export class DisabledSender implements ChannelSender {
  readonly why: string;

  constructor(why: string) {
    this.why = why;
  }

  async send(): Promise<SendOutcome> {
    return { ok: false, messageId: null, skipped: this.why, error: null };
  }

  async edit(): Promise<SendOutcome> {
    return { ok: false, messageId: null, skipped: this.why, error: null };
  }
}
