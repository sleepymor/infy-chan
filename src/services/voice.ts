/**
 * Discord voice-channel session and playback queue.
 *
 * One connection per guild, one audio player, one serial TTS queue. The queue is
 * deliberate: two people can type `/voice say` at once, but Discord should hear
 * complete sentences, not two synthesized voices talking over each other.
 */

import {
  AudioPlayerStatus,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import type { AudioPlayer, VoiceConnection } from "@discordjs/voice";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import type { Client, Guild, VoiceChannel } from "discord.js";
import ffmpegStatic from "ffmpeg-static";

import type { Logger } from "../utils/logger.ts";
import type { TtsService } from "./tts.ts";

export interface VoiceServiceOptions {
  client: Client;
  tts: TtsService;
  logger: Logger;
  /** Leave after this long with an empty queue. 0 disables the timer. */
  idleDisconnectMs: number;
}

interface VoiceJob {
  text: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface VoiceSession {
  guildId: string;
  channelId: string;
  channelName: string;
  connection: VoiceConnection;
  player: AudioPlayer;
  queue: VoiceJob[];
  running: boolean;
  current: VoiceJob | undefined;
  idleTimer: NodeJS.Timeout | undefined;
}

export interface VoiceStatus {
  connected: boolean;
  channelId?: string;
  channelName?: string;
  speaking: boolean;
  queued: number;
  tts: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class VoiceService {
  private readonly options: VoiceServiceOptions;
  private readonly log: Logger;
  private readonly sessions = new Map<string, VoiceSession>();

  constructor(options: VoiceServiceOptions) {
    this.options = options;
    this.log = options.logger.child({ component: "voice" });
    // prism-media (used by @discordjs/voice) looks this up before falling back
    // to a system ffmpeg that this host does not have. The CJS package exports a
    // bare string; guard the type because its declaration is a default export.
    const ffmpegPath = typeof ffmpegStatic === "string" ? ffmpegStatic : null;
    if (ffmpegPath) process.env.FFMPEG_PATH = ffmpegPath;
  }

  async join(guild: Guild, channel: VoiceChannel): Promise<{ channelId: string; channelName: string }> {
    if (channel.type !== ChannelType.GuildVoice) {
      throw new Error("I can only join a normal voice channel.");
    }

    const existing = this.sessions.get(guild.id);
    if (existing?.channelId === channel.id) {
      return { channelId: existing.channelId, channelName: existing.channelName };
    }
    if (existing) this.leave(guild.id);

    const me = guild.members.me ?? (await guild.members.fetchMe());
    const permissions = channel.permissionsFor(me);
    if (!permissions?.has([PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
      throw new Error("I need Connect and Speak permissions in that voice channel.");
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false,
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch (error) {
      connection.destroy();
      throw new Error(`Could not join voice: ${errorMessage(error)}`);
    }

    const player = createAudioPlayer();
    connection.subscribe(player);
    player.on("error", (error) => {
      this.log.error("audio player error", { guildId: guild.id, error: error.message });
    });

    const session: VoiceSession = {
      guildId: guild.id,
      channelId: channel.id,
      channelName: channel.name,
      connection,
      player,
      queue: [],
      running: false,
      current: undefined,
      idleTimer: undefined,
    };
    this.sessions.set(guild.id, session);

    // A network blip can destroy the connection without a `/voice leave`.
    // Drop the queue and let the next command create a fresh session.
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      this.dropSession(guild.id);
    });

    this.armIdle(session);
    this.log.info("voice joined", {
      guildId: guild.id,
      channelId: channel.id,
      channel: channel.name,
    });
    return { channelId: channel.id, channelName: channel.name };
  }

  leave(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    if (!session) return false;
    this.dropSession(guildId);
    session.connection.destroy();
    this.log.info("voice left", {
      guildId,
      channelId: session.channelId,
      channel: session.channelName,
    });
    return true;
  }

  /**
   * Queue text for speech. Resolves when this particular utterance has finished
   * playing; rejects if synthesis or playback fails or the bot leaves first.
   */
  speak(guildId: string, text: string): Promise<void> {
    const session = this.sessions.get(guildId);
    if (!session) {
      return Promise.reject(new Error("I am not connected to a voice channel. Use `/voice join` first."));
    }
    this.clearIdle(session);
    return new Promise<void>((resolve, reject) => {
      session.queue.push({ text, resolve, reject });
      void this.runQueue(session);
    });
  }

  status(guildId: string): VoiceStatus {
    const session = this.sessions.get(guildId);
    if (!session) {
      return { connected: false, speaking: false, queued: 0, tts: this.options.tts.describe() };
    }
    return {
      connected: true,
      channelId: session.channelId,
      channelName: session.channelName,
      speaking: session.running,
      queued: session.queue.length + (session.current ? 1 : 0),
      tts: this.options.tts.describe(),
    };
  }

  isConnected(guildId: string): boolean {
    return this.sessions.has(guildId);
  }

  channelId(guildId: string): string | undefined {
    return this.sessions.get(guildId)?.channelId;
  }

  destroy(): void {
    for (const guildId of [...this.sessions.keys()]) this.leave(guildId);
  }

  private async runQueue(session: VoiceSession): Promise<void> {
    if (session.running) return;
    session.running = true;
    try {
      while (session.queue.length > 0 && this.sessions.has(session.guildId)) {
        const job = session.queue.shift();
        if (!job) break;
        session.current = job;
        try {
          const audio = await this.options.tts.synthesize(job.text);
          try {
            await this.play(session, audio.path);
            job.resolve();
          } finally {
            await audio.cleanup();
          }
        } catch (error) {
          this.log.warn("voice speech failed", { guildId: session.guildId, error: errorMessage(error) });
          job.reject(error instanceof Error ? error : new Error(errorMessage(error)));
        } finally {
          session.current = undefined;
        }
      }
    } finally {
      session.running = false;
      if (this.sessions.has(session.guildId)) this.armIdle(session);
    }
  }

  private play(session: VoiceSession, path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (session.connection.state.status === VoiceConnectionStatus.Destroyed) {
        reject(new Error("Voice connection is closed."));
        return;
      }

      const resource = createAudioResource(path, { inputType: StreamType.Arbitrary });
      const cleanup = (): void => {
        session.player.off(AudioPlayerStatus.Idle, onIdle);
        session.player.off("error", onError);
        session.connection.off(VoiceConnectionStatus.Destroyed, onDestroyed);
      };
      const onIdle = (): void => {
        cleanup();
        resolve();
      };
      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };
      const onDestroyed = (): void => {
        cleanup();
        reject(new Error("Voice connection closed during playback."));
      };

      session.player.once(AudioPlayerStatus.Idle, onIdle);
      session.player.once("error", onError);
      session.connection.once(VoiceConnectionStatus.Destroyed, onDestroyed);
      session.player.play(resource);
    });
  }

  private dropSession(guildId: string): void {
    const session = this.sessions.get(guildId);
    if (!session) return;
    this.sessions.delete(guildId);
    this.clearIdle(session);
    const error = new Error("Voice connection closed.");
    session.current?.reject(error);
    for (const job of session.queue) job.reject(error);
    session.queue.length = 0;
    session.current = undefined;
  }

  private armIdle(session: VoiceSession): void {
    this.clearIdle(session);
    if (this.options.idleDisconnectMs <= 0) return;
    session.idleTimer = setTimeout(() => {
      if (session.queue.length === 0 && !session.running) this.leave(session.guildId);
    }, this.options.idleDisconnectMs);
    session.idleTimer.unref?.();
  }

  private clearIdle(session: VoiceSession): void {
    if (!session.idleTimer) return;
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
  }
}
