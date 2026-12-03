/**
 * Text-to-speech adapters.
 *
 * Edge TTS is the preferred voice: it has natural Indonesian and English
 * neural voices. It is an online Microsoft service, so the operator can force
 * the fully local Windows SAPI adapter with `INFY_VOICE_TTS_PROVIDER=sapi`.
 * `auto` tries Edge first and falls back to SAPI if Edge is unavailable.
 */

import { spawn } from "node:child_process";
import { mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import ffmpegStatic from "ffmpeg-static";

import type { Logger } from "../utils/logger.ts";
import { detectTextLanguage } from "../utils/language.ts";
import type { RvcService } from "./rvc.ts";
import { prepareTtsText } from "./tts-text.ts";

export type TtsProvider = "auto" | "sapi" | "edge";
export type ResolvedTtsProvider = Exclude<TtsProvider, "auto">;

export interface TtsServiceOptions {
  provider: TtsProvider;
  pythonPath: string;
  voiceId: string;
  voiceEn: string;
  sapiVoice: string;
  timeoutMs: number;
  maxChars: number;
  /** Edge TTS pitch shift in Hz. Positive is higher; SAPI ignores this. */
  pitchHz?: number | undefined;
  /** Speech rate shift in percent. Positive is faster; negative is slower. */
  ratePercent?: number | undefined;
  /** Optional RVC timbre conversion applied after Edge/SAPI synthesis. */
  rvc?: RvcService | undefined;
  logger: Logger;
}

export interface TtsAudio {
  path: string;
  provider: ResolvedTtsProvider;
  /** Remove the temporary directory that owns the audio and text files. */
  cleanup: () => Promise<void>;
}

const SAPI_SCRIPT = fileURLToPath(new URL("../../scripts/tts-sapi.ps1", import.meta.url));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runCommand(command: string, args: readonly string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 4_000) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4_000) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`${command} failed to start: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error(`${command} exited with code ${code ?? "unknown"}: ${stderr.trim().slice(-800)}`));
    });
  });
}

async function requireAudio(path: string): Promise<void> {
  const info = await stat(path);
  if (!info.isFile() || info.size < 256) {
    throw new Error(`TTS produced an empty audio file (${info.size} bytes)`);
  }
}

export class TtsService {
  private readonly options: TtsServiceOptions;
  private readonly log: Logger;

  constructor(options: TtsServiceOptions) {
    this.options = options;
    this.log = options.logger.child({ component: "tts" });
  }

  describe(): string {
    const base =
      this.options.provider === "auto" ? "auto (Edge, SAPI fallback)" : this.options.provider;
    const shape: string[] = [];
    const pitch = this.options.pitchHz ?? 0;
    const rate = this.options.ratePercent ?? 0;
    if (pitch !== 0) shape.push(`pitch ${pitch > 0 ? "+" : ""}${pitch}Hz`);
    if (rate !== 0) shape.push(`rate ${rate > 0 ? "+" : ""}${rate}%`);
    if (this.options.rvc) shape.push(this.options.rvc.describe());
    return shape.length > 0 ? `${base} · ${shape.join(" · ")}` : base;
  }

  async synthesize(text: string): Promise<TtsAudio> {
    const clean = prepareTtsText(text, this.options.maxChars);
    if (clean.length === 0) throw new Error("TTS text is empty after filtering");

    const dir = await mkdtemp(join(tmpdir(), "infy-chan-tts-"));
    const textPath = join(dir, "speech.txt");
    await writeFile(textPath, clean, "utf8");
    const cleanup = async (): Promise<void> => {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    };

    try {
      let audio: { path: string; provider: ResolvedTtsProvider } | null = null;
      if (this.options.provider !== "sapi") {
        try {
          audio = await this.edge(clean, textPath, dir);
        } catch (error) {
          if (this.options.provider === "edge") throw error;
          this.log.warn("Edge TTS failed; falling back to Windows SAPI", { error: errorMessage(error) });
        }
      }
      if (!audio) audio = await this.sapi(textPath, dir);

      let converted = audio;
      if (this.options.rvc) {
        try {
          const path = await this.options.rvc.convert(audio.path, join(dir, "speech.rvc.wav"));
          converted = { path: await this.limitPeak(path, dir), provider: audio.provider };
        } catch (error) {
          // RVC is an enhancement, not a requirement. Keep the original TTS
          // audio if the Python environment, model, or GPU is unavailable.
          this.log.warn("RVC conversion failed; using TTS voice", {
            error: errorMessage(error),
          });
        }
      }
      return { ...converted, cleanup };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  /**
   * RVC models are trained hot and can peak close to 0 dBFS, so the converted
   * line gets a -1 dB ceiling. A failure here is not fatal: the unlimited file
   * is still perfectly playable.
   */
  private async limitPeak(inputPath: string, dir: string): Promise<string> {
    const ffmpegPath = typeof ffmpegStatic === "string" ? ffmpegStatic : null;
    if (!ffmpegPath) return inputPath;
    const output = join(dir, "speech.limited.wav");
    try {
      await runCommand(
        ffmpegPath,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          inputPath,
          "-af",
          // `level=0` disables alimiter's automatic gain: without it the filter
          // boosts quiet audio and can push the peak back to 0 dBFS.
          "alimiter=level_in=1:level_out=1:limit=0.891:attack=5:release=50:level=0",
          "-c:a",
          "pcm_s16le",
          output,
        ],
        this.options.timeoutMs,
      );
      await rename(output, inputPath);
      return inputPath;
    } catch (error) {
      this.log.warn("could not peak-limit RVC audio", { error: errorMessage(error) });
      return inputPath;
    }
  }

  private async edge(
    clean: string,
    textPath: string,
    dir: string,
  ): Promise<{ path: string; provider: "edge" }> {
    const language = detectTextLanguage(clean);
    const voice = language === "id" ? this.options.voiceId : this.options.voiceEn;
    const output = join(dir, "speech.mp3");
    const args = [
      "-m",
      "edge_tts",
      "--file",
      textPath,
      "--voice",
      voice,
      "--write-media",
      output,
      "--no-progress",
    ];
    const pitch = this.options.pitchHz ?? 0;
    if (pitch !== 0) args.push("--pitch", `${pitch > 0 ? "+" : ""}${pitch}Hz`);
    const rate = this.options.ratePercent ?? 0;
    if (rate !== 0) args.push("--rate", `${rate > 0 ? "+" : ""}${rate}%`);
    await runCommand(this.options.pythonPath, args, this.options.timeoutMs);
    await requireAudio(output);
    return { path: output, provider: "edge" };
  }

  private async sapi(
    textPath: string,
    dir: string,
  ): Promise<{ path: string; provider: "sapi" }> {
    if (process.platform !== "win32") {
      throw new Error("Windows SAPI is only available on win32");
    }
    const output = join(dir, "speech.wav");
    const args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      SAPI_SCRIPT,
      "-TextFile",
      textPath,
      "-OutputFile",
      output,
    ];
    if (this.options.sapiVoice.trim().length > 0) {
      args.push("-VoiceName", this.options.sapiVoice.trim());
    }
    const sapiRate = Math.max(-10, Math.min(10, Math.round((this.options.ratePercent ?? 0) / 10)));
    if (sapiRate !== 0) args.push("-Rate", String(sapiRate));
    await runCommand("powershell.exe", args, this.options.timeoutMs);
    await requireAudio(output);
    return { path: output, provider: "sapi" };
  }
}
