/**
 * Discord client wrapper and slash command registration.
 */

import { Client, GatewayIntentBits, REST, Routes } from "discord.js";
import type { Interaction, ChatInputCommandInteraction, Message } from "discord.js";

import { COMMANDS } from "./commands.ts";
import type { Logger } from "../utils/logger.ts";
import type { DiscordConfig } from "../config.ts";

export interface DiscordClientOptions {
  config: DiscordConfig;
  logger: Logger;
  onReady?: () => void;
  onError?: (error: Error) => void;
  /**
   * Request `GuildMessages` + the privileged `MessageContent` intent and emit
   * `onMessage`. Only set this when mention replies are enabled; the login
   * falls back to slash-only mode when Discord rejects the privileged intent.
   */
  messageIntents?: boolean;
  /** Request non-privileged guild voice states so `/voice join` can see the caller's channel. */
  voiceEnabled?: boolean;
  onMessage?: (message: Message) => void | Promise<void>;
}

export class DiscordBot {
  private _client: Client;
  private readonly logger: Logger;
  private readonly config: DiscordConfig;
  private readonly options: DiscordClientOptions;
  private readonly commandHandlers = new Map<string, (interaction: ChatInputCommandInteraction) => Promise<void>>();
  private messageIntentsActive: boolean;

  constructor(options: DiscordClientOptions) {
    this.config = options.config;
    this.options = options;
    this.logger = options.logger.child({ component: "discord" });
    this.messageIntentsActive = options.messageIntents === true;
    this._client = this.createClient(this.messageIntentsActive);
  }

  get client(): Client {
    return this._client;
  }

  /** False when Discord refused the privileged intent or it was never requested. */
  get messageRepliesActive(): boolean {
    return this.messageIntentsActive;
  }

  private createClient(withMessageIntents: boolean): Client {
    const intents = withMessageIntents
      ? [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
      : [GatewayIntentBits.Guilds];
    if (this.options.voiceEnabled === true) intents.push(GatewayIntentBits.GuildVoiceStates);

    const client = new Client({ intents });

    client.on("clientReady", () => {
      this.logger.info("discord client ready", {
        user: client.user?.tag,
        guilds: client.guilds.cache.size,
        messageIntents: withMessageIntents,
      });
      this.options.onReady?.();
    });

    client.on("interactionCreate", async (interaction: Interaction) => {
      if (!interaction.isChatInputCommand()) return;
      const handler = this.commandHandlers.get(interaction.commandName);
      if (!handler) {
        await interaction.reply({ content: "Unknown command.", ephemeral: true }).catch(() => {});
        return;
      }
      try {
        await handler(interaction);
      } catch (error) {
        this.logger.error("command handler failed", {
          command: interaction.commandName,
          error: error instanceof Error ? error.message : String(error),
        });
        const content = "An error occurred while processing your command.";
        if (interaction.replied || interaction.deferred) {
          await interaction.followUp({ content, ephemeral: true }).catch(() => {});
        } else {
          await interaction.reply({ content, ephemeral: true }).catch(() => {});
        }
      }
    });

    client.on("error", (error) => {
      this.logger.error("discord client error", { error: error.message });
      this.options.onError?.(error);
    });

    if (withMessageIntents) {
      client.on("messageCreate", (message) => {
        void this.dispatchMessage(message);
      });
    }

    return client;
  }

  private async dispatchMessage(message: Message): Promise<void> {
    try {
      await this.options.onMessage?.(message);
    } catch (error) {
      this.logger.error("message handler failed", {
        channel: message.channelId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  registerCommand(name: string, handler: (interaction: ChatInputCommandInteraction) => Promise<void>): void {
    this.commandHandlers.set(name, handler);
  }

  async connect(): Promise<void> {
    try {
      await this._client.login(this.config.token);
    } catch (error) {
      const code = (error as { code?: number | string }).code;
      const disallowed = Number(code) === 4014 || /disallowed intents/i.test(error instanceof Error ? error.message : "");
      if (!this.messageIntentsActive || !disallowed) throw error;

      // The operator enabled mention replies but the Developer Portal toggle is
      // still off. Keep the bot online in slash-only mode rather than crash-looping.
      this.messageIntentsActive = false;
      this.logger.warn(
        "Discord rejected the Message Content intent; mention replies are disabled. " +
          `Enable MESSAGE CONTENT INTENT at https://discord.com/developers/applications/${this.config.applicationId}/bot and restart.`,
      );
      this._client.destroy();
      this._client = this.createClient(false);
      await this._client.login(this.config.token);
    }
  }

  async disconnect(): Promise<void> {
    this._client.destroy();
  }

  get user() {
    return this._client.user;
  }

  get guilds() {
    return this._client.guilds;
  }
}

/**
 * Register slash commands with Discord. Run this once after updating command definitions,
 * or whenever the bot joins a new server.
 */
export async function registerSlashCommands(config: DiscordConfig, logger: Logger): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(config.token);
  const body = COMMANDS;

  try {
    if (config.guildIds.length > 0) {
      for (const guildId of config.guildIds) {
        logger.info("registering guild commands", { guild: guildId, count: body.length });
        await rest.put(Routes.applicationGuildCommands(config.applicationId, guildId), { body });
      }
      logger.info("guild commands registered", { guilds: config.guildIds });
    } else {
      logger.info("registering global commands", { count: body.length });
      await rest.put(Routes.applicationCommands(config.applicationId), { body });
      logger.info("global commands registered (may take ~1 hour to propagate)");
    }
  } catch (error) {
    logger.error("command registration failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
