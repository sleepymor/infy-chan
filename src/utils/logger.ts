/**
 * Structured logger.
 *
 * Emits one JSON object per line to stdout (and optionally a size-capped file).
 * Secrets are scrubbed at this boundary so no call site has to remember to.
 */

import { appendFileSync, existsSync, renameSync, statSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { isSecretName, redactValue, scrubText } from "./redact.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogFields {
  [key: string]: unknown;
}

export interface LoggerOptions {
  level: LogLevel;
  /** Optional file sink in addition to stdout. */
  file?: string | undefined;
  /** Rotate the file sink once it exceeds this many bytes. */
  maxBytes?: number | undefined;
  /** Extra values (tokens, urls) that must never appear anywhere in output. */
  forbidden?: readonly string[] | undefined;
}

type Sink = (line: string) => void;

const MAX_STRING_LENGTH = 2000;

function sanitizeValue(value: unknown, forbidden: readonly string[], depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  const type = typeof value;
  if (type === "string") {
    const s = value as string;
    const scrubbed = scrubText(s, forbidden);
    return scrubbed.length > MAX_STRING_LENGTH ? `${scrubbed.slice(0, MAX_STRING_LENGTH)}…<truncated>` : scrubbed;
  }
  if (type === "number" || type === "boolean") return value;
  if (type === "bigint") return String(value);
  if (depth > 4) return "<deep>";
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => sanitizeValue(item, forbidden, depth + 1));
  }
  if (value instanceof Error) {
    return { name: value.name, message: scrubText(value.message, forbidden), stack: undefined };
  }
  if (type === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSecretName(key) ? redactValue(String(raw ?? "")) : sanitizeValue(raw, forbidden, depth + 1);
    }
    return out;
  }
  return String(value);
}

export class Logger {
  private readonly level: LogLevel;
  private readonly forbidden: readonly string[];
  private readonly sink: Sink | undefined;
  private readonly bindings: LogFields;
  private bytesWritten: number;

  constructor(options: LoggerOptions, bindings: LogFields = {}) {
    this.level = options.level;
    this.forbidden = options.forbidden ?? [];
    this.bindings = bindings;

    let sink: Sink | undefined;
    if (options.file) {
      const file = options.file;
      const maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
      mkdirSync(dirname(file), { recursive: true });
      this.bytesWritten = existsSync(file) ? statSync(file).size : 0;
      sink = (line: string): void => {
        if (this.bytesWritten > maxBytes) {
          try {
            renameSync(file, `${file}.1`);
            this.bytesWritten = 0;
          } catch {
            /* rotation is best-effort; never lose the log line over a rename failure */
          }
        }
        try {
          appendFileSync(file, line, "utf8");
          this.bytesWritten += Buffer.byteLength(line, "utf8");
        } catch {
          /* file sink failure must never take the process down; stdout still has the line */
        }
      };
    } else {
      this.bytesWritten = 0;
    }
    this.sink = sink;
  }

  child(bindings: LogFields): Logger {
    const child = new Logger(
      { level: this.level, forbidden: this.forbidden },
      { ...this.bindings, ...bindings },
    );
    return child;
  }

  debug(message: string, fields?: LogFields): void {
    this.write("debug", message, fields);
  }
  info(message: string, fields?: LogFields): void {
    this.write("info", message, fields);
  }
  warn(message: string, fields?: LogFields): void {
    this.write("warn", message, fields);
  }
  error(message: string, fields?: LogFields): void {
    this.write("error", message, fields);
  }

  private write(level: LogLevel, message: string, fields?: LogFields): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const record: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      msg: scrubText(message, this.forbidden),
      ...this.bindings,
      ...(fields ?? {}),
    };
    const clean = sanitizeValue(record, this.forbidden, 0) as Record<string, unknown>;
    const line = `${JSON.stringify(clean)}\n`;
    process.stdout.write(line);
    this.sink?.(line);
  }
}

export function parseLogLevel(raw: string | undefined): LogLevel {
  const value = (raw ?? "info").toLowerCase();
  if (value === "debug" || value === "info" || value === "warn" || value === "error") return value;
  return "info";
}
