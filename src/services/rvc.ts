/**
 * Optional RVC voice conversion.
 *
 * Edge/SAPI produce the words; an RVC model (for example a Hatsune Miku
 * timbre) re-voices the result before Discord plays it.
 *
 * RVC lives in its own Python environment (PyTorch + CUDA + model files), so
 * it is isolated behind a subprocess. Spawning `core.py infer` per utterance
 * costs ~45s because every call re-imports PyTorch and reloads the model, so
 * this service instead keeps Applio's JSON-lines worker
 * (`rvc/infer/worker.py`) alive and streams jobs to it. Warm conversions take
 * roughly 1s for a 6s clip on a GTX 1650.
 *
 * Every failure path is non-fatal: the caller keeps the plain TTS audio when
 * the worker, model, Python environment, or GPU is unavailable.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type { Logger } from "../utils/logger.ts";

export type RvcF0Method = "rmvpe" | "fcpe" | "crepe";

export interface RvcServiceOptions {
  /** Python executable from the RVC virtual environment. */
  pythonPath: string;
  /** Directory containing Applio's `core.py` and the `rvc` package. */
  applioDir: string;
  modelPath: string;
  indexPath: string;
  pitch: number;
  indexRate: number;
  f0Method: RvcF0Method;
  protect: number;
  /** Per-utterance conversion budget. */
  timeoutMs: number;
  /** Budget for the first worker start (PyTorch import + CUDA init). */
  startupTimeoutMs?: number;
  /** Load the embedder in the background right after the worker starts. */
  warmup?: boolean;
  /**
   * Also run a throwaway conversion at warmup so the 200 MB feature index and
   * the CUDA kernels are resident before the first real line. Adds ~5 s to
   * startup and removes ~5 s from the first utterance.
   */
  primeIndex?: boolean;
  logger: Logger;
}

export interface RvcCommandOptions {
  applioDir: string;
  modelPath: string;
  indexPath: string;
  pitch: number;
  indexRate: number;
  f0Method: RvcF0Method;
  protect: number;
}

/** Bootstrap the worker as a module so relative imports resolve from applioDir. */
const WORKER_BOOTSTRAP = "from rvc.infer.worker import run_worker; run_worker()";

const DEFAULT_STARTUP_TIMEOUT_MS = 90_000;
const MAX_LINE_BYTES = 256 * 1024;
const MAX_LOG_CHARS = 8_000;

interface WorkerMessage {
  _applio_ipc?: boolean;
  type?: string;
  id?: string | null;
  message?: string;
  error?: string;
  traceback?: string;
  success?: boolean;
  outputPath?: string;
  info?: string;
}

interface PendingJob {
  resolve: (message: WorkerMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function resolvePath(value: string, baseDir: string): string {
  return isAbsolute(value) ? value : resolve(baseDir, value);
}

function resolveExecutable(value: string, baseDir: string): string {
  if (/^[A-Za-z]:[\\/]/.test(value) || /[\\/]/.test(value)) {
    return resolvePath(value, baseDir);
  }
  return value;
}

/**
 * Build the one-shot Applio CLI arguments. The live path uses the worker, but
 * keeping this pure helper documents the equivalent CLI call and lets tests
 * assert the model paths without importing PyTorch.
 */
export function buildRvcArgs(
  options: RvcCommandOptions,
  inputPath: string,
  outputPath: string,
  baseDir = process.cwd(),
): string[] {
  const applioDir = resolvePath(options.applioDir, baseDir);
  return [
    resolve(applioDir, "core.py"),
    "infer",
    "--input-path",
    inputPath,
    "--output-path",
    outputPath,
    "--pth-path",
    resolvePath(options.modelPath, baseDir),
    "--index-path",
    resolvePath(options.indexPath, baseDir),
    "--pitch",
    String(options.pitch),
    "--index-rate",
    String(options.indexRate),
    "--protect",
    String(options.protect),
    "--f0-method",
    options.f0Method,
    "--export-format",
    "WAV",
  ];
}

export class RvcService {
  private readonly options: RvcServiceOptions;
  private readonly log: Logger;
  private readonly baseDir: string;

  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private disposing = false;
  private stdoutBuffer = "";
  private stderrTail = "";
  private jobSeq = 0;
  private readonly pending = new Map<string, PendingJob>();
  /** Serialises conversions: one worker, one GPU, one job at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: RvcServiceOptions, baseDir = process.cwd()) {
    this.options = options;
    this.log = options.logger.child({ component: "rvc" });
    this.baseDir = baseDir;
  }

  describe(): string {
    return `RVC ${basename(this.options.modelPath)}`;
  }

  /**
   * Start the worker, load the embedder, and page in the feature index ahead of
   * the first utterance. Safe to call more than once; failures are logged and
   * never thrown.
   */
  async prewarm(): Promise<void> {
    try {
      await this.ensureWorker();
    } catch (error) {
      this.log.warn("RVC worker unavailable; voice will use the plain TTS timbre", {
        error: errorMessage(error),
      });
    }
  }

  async convert(inputPath: string, outputPath: string): Promise<string> {
    return this.enqueue(async () => {
      await mkdir(dirname(outputPath), { recursive: true });
      await this.ensureWorker();

      const startedAt = Date.now();
      const message = await this.request({
        command: "infer",
        inputPath,
        outputPath,
        params: this.inferParams(),
      });
      if (message.success === false) {
        throw new Error(message.error ?? "RVC worker reported a failed conversion");
      }

      // The worker appends the export format extension itself.
      const produced = message.outputPath ?? outputPath;
      const info = await stat(produced);
      if (!info.isFile() || info.size < 256) {
        throw new Error(`RVC produced an empty audio file (${info.size} bytes)`);
      }
      this.log.info("RVC conversion complete", {
        durationMs: Date.now() - startedAt,
        file: basename(produced),
      });
      return produced;
    });
  }

  async dispose(): Promise<void> {
    this.disposing = true;
    const child = this.child;
    this.child = null;
    this.ready = null;
    this.rejectAll(new Error("RVC worker stopped"));
    if (!child || child.killed) return;
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolvePromise();
      }, 5_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolvePromise();
      });
      child.stdin.end();
      child.kill();
    });
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    // Keep the chain alive even when a job rejects.
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ensureWorker(): Promise<void> {
    if (this.disposing) throw new Error("RVC service is shutting down");
    if (this.child && this.ready) return this.ready;
    this.ready = this.startWorker();
    return this.ready;
  }

  private startWorker(): Promise<void> {
    if (this.disposing) return Promise.reject(new Error("RVC service is shutting down"));
    const cwd = resolvePath(this.options.applioDir, this.baseDir);
    const pythonPath = resolveExecutable(this.options.pythonPath, this.baseDir);
    const startupTimeoutMs = this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;

    this.log.info("starting RVC worker", { python: pythonPath, cwd });
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(pythonPath, ["-c", WORKER_BOOTSTRAP], {
        cwd,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          PYTHONIOENCODING: "utf-8",
          PYTHONUNBUFFERED: "1",
          // Applio looks for its bundled ffmpeg/ffprobe next to core.py.
          PATH: `${cwd};${process.env.PATH ?? ""}`,
        },
      });
    } catch (error) {
      throw new Error(`RVC worker failed to start (${pythonPath}): ${errorMessage(error)}`);
    }

    this.child = child;
    this.stdoutBuffer = "";
    this.stderrTail = "";

    return new Promise<void>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
          this.fail(new Error(`RVC worker did not become ready within ${startupTimeoutMs}ms`));
      }, startupTimeoutMs);

      const settle = (error?: Error): void => {
        clearTimeout(timer);
          if (error) reject(error);
        else resolvePromise();
      };

      this.readySettler = settle;

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-MAX_LOG_CHARS);
      });
      child.once("error", (error) => {
        this.fail(new Error(`RVC worker failed to start (${pythonPath}): ${error.message}`));
      });
      child.once("exit", (code, signal) => {
        if (this.child === child) {
          this.child = null;
          this.ready = null;
            }
        const detail = this.stderrTail.trim().slice(-1_200);
        const error = new Error(
          `RVC worker exited (code ${code ?? "null"}, signal ${signal ?? "none"})` +
            (detail ? `: ${detail}` : ""),
        );
        if (!this.disposing) this.log.warn("RVC worker stopped", { code, signal, detail });
        this.rejectAll(error);
        this.settle(error);
      });
    });
  }

  private readySettler: ((error?: Error) => void) | null = null;

  private settle(error?: Error): void {
    const settler = this.readySettler;
    this.readySettler = null;
    settler?.(error);
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > MAX_LINE_BYTES * 4) {
      // A progress bar without newlines: drop the backlog instead of growing.
      const newline = this.stdoutBuffer.lastIndexOf("\n");
      this.stdoutBuffer = newline >= 0 ? this.stdoutBuffer.slice(newline + 1) : "";
    }
    let index: number;
    while ((index = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, index).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string): void {
    if (!line.startsWith("{")) return;
    let message: WorkerMessage;
    try {
      message = JSON.parse(line) as WorkerMessage;
    } catch {
      return;
    }
    if (!message._applio_ipc) return;

    if (message.type === "ready") {
      this.log.info("RVC worker ready");
      // Readiness includes the embedder and index page-in so the first real
      // utterance is as fast as the second.
      void this.finishStartup();
      return;
    }
    if (message.type === "log") {
      if (message.message) this.log.debug("RVC worker log", { message: message.message });
      return;
    }

    const id = message.id;
    if (!id) return;
    const job = this.pending.get(id);
    if (!job) return;
    this.pending.delete(id);
    clearTimeout(job.timer);
    if (message.type === "error") {
      if (message.traceback) {
        this.log.debug("RVC worker traceback", { traceback: message.traceback.slice(-2_000) });
      }
      job.reject(new Error(message.error ?? "RVC worker reported an error"));
      return;
    }
    job.resolve(message);
  }

  /**
   * Load the contentvec embedder and warm CUDA in the background. The worker
   * answers `ping` only after `warmup` finishes, so the pong is the barrier.
   */
  private async finishStartup(): Promise<void> {
    if (this.options.warmup !== false) await this.warmup();
    this.settle();
  }

  private async warmup(): Promise<void> {
    const startupTimeoutMs = this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    try {
      await this.request({ command: "warmup" }, startupTimeoutMs);
      this.log.info("RVC worker warmed up");
    } catch (error) {
      // Not fatal: the first conversion will simply be slower.
      this.log.debug("RVC warmup skipped", { error: errorMessage(error) });
      return;
    }
    if (this.options.primeIndex === false) return;
    try {
      await this.primePipeline(startupTimeoutMs);
      this.log.info("RVC feature index preloaded");
    } catch (error) {
      this.log.debug("RVC index preload skipped", { error: errorMessage(error) });
    }
  }

  /**
   * Run one throwaway conversion so the feature index and CUDA kernels used by
   * real utterances are already resident. The audio is a quiet 220 Hz tone in
   * the OS temp directory and is deleted immediately.
   */
  private async primePipeline(timeoutMs: number): Promise<void> {
    const inputPath = join(tmpdir(), `infy-rvc-prime-in-${process.pid}.wav`);
    const outputPath = join(tmpdir(), `infy-rvc-prime-out-${process.pid}.wav`);
    try {
      await writeFile(inputPath, buildPrimeToneWav());
      await this.request(
        { command: "infer", inputPath, outputPath, params: this.inferParams() },
        timeoutMs,
      );
    } finally {
      await rm(inputPath, { force: true }).catch(() => {});
      await rm(outputPath, { force: true }).catch(() => {});
    }
  }

  private inferParams(): Record<string, unknown> {
    return {
      pthPath: resolvePath(this.options.modelPath, this.baseDir),
      indexPath: resolvePath(this.options.indexPath, this.baseDir),
      pitch: this.options.pitch,
      indexRate: this.options.indexRate,
      protect: this.options.protect,
      f0Method: this.options.f0Method,
      exportFormat: "WAV",
    };
  }

  private request(
    payload: { command: string } & Record<string, unknown>,
    timeoutMs = this.options.timeoutMs,
  ): Promise<WorkerMessage> {
    const child = this.child;
    if (!child || child.killed || !child.stdin.writable) {
      return Promise.reject(new Error("RVC worker is not running"));
    }
    const id = `job-${++this.jobSeq}`;
    return new Promise<WorkerMessage>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // A hung conversion leaves the worker state unknown: recycle it so the
        // next utterance starts from a clean process.
        this.log.warn("RVC job timed out; restarting worker", { timeoutMs });
        this.fail(new Error(`RVC conversion timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject, timer });

      const frame = { ...payload, id };
      // `warmup` emits only log lines, so pair it with a ping barrier.
      const lines =
        payload.command === "warmup"
          ? [JSON.stringify(frame), JSON.stringify({ command: "ping", id })]
          : [JSON.stringify(frame)];
      try {
        for (const line of lines) child.stdin.write(`${line}\n`);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error(`RVC worker stdin failed: ${errorMessage(error)}`));
      }
    });
  }

  private fail(error: Error): void {
    this.rejectAll(error);
    this.settle(error);
    const child = this.child;
    this.child = null;
    this.ready = null;
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
  }

  private rejectAll(error: Error): void {
    for (const [id, job] of this.pending) {
      clearTimeout(job.timer);
      job.reject(error);
      this.pending.delete(id);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A short, quiet, fade-in/out sine in a 16-bit mono PCM WAV container. Pure
 * enough for the pitch extractor to produce a usable f0 curve, and never heard
 * by anyone: it only exists to page in the model's feature index.
 */
export function buildPrimeToneWav(durationSeconds = 0.8, sampleRate = 24_000): Buffer {
  const frames = Math.floor(durationSeconds * sampleRate);
  const fade = Math.min(Math.floor(0.02 * sampleRate), Math.floor(frames / 4));
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    const envelope = i < fade ? i / fade : i >= frames - fade ? (frames - i) / fade : 1;
    const sample = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.2 * envelope;
    data.writeInt16LE(Math.round(sample * 32_767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
