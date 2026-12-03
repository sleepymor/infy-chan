/**
 * Scheduler — the only place in the bot that owns "run this later".
 *
 * Two job shapes:
 *  - interval jobs (Kuma polling, NVD/KEV sync): a fixed cadence, plus an
 *    optional dynamic override so a pending state transition can pull the next
 *    Kuma poll forward without disturbing the baseline interval.
 *  - wall-clock jobs (security digest, repo of the week, daily post): fire at a
 *    HH:MM in `INFY_TIMEZONE`, resolved through `nextWallClock` so DST and
 *    half-hour zones stay correct. Each occurrence is made idempotent by the
 *    `publication` ledger, not by the scheduler — a restart that misses a fire
 *    time does not double-post, and a restart that re-crosses one does not
 *    re-post either.
 *
 * Deliberate properties:
 *  - A job that throws is caught, logged, and rescheduled. One bad cycle must
 *    never kill the loop; a monitoring bot dying silently is the failure this
 *    whole project exists to avoid.
 *  - Jobs never overlap themselves. If a run is still in flight when its next
 *    tick arrives, the tick is skipped and counted, not queued.
 *  - `stop()` clears every timer, so shutdown is deterministic and tests do not
 *    leak handles into the Node event loop.
 */

import type { Logger } from "./utils/logger.ts";
import { nextWallClock, MS_PER_MINUTE } from "./utils/time.ts";

export interface Clock {
  now(): number;
}

export interface TimerHandle {
  dispose(): void;
}

/** Injectable timer so tests drive time without real sleeps. */
export interface SchedulerTimers {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const realTimers: SchedulerTimers = {
  setTimeout(fn: () => void, ms: number): TimerHandle {
    const t = setTimeout(fn, ms);
    t.unref();
    return { dispose: () => clearTimeout(t) };
  },
  clearTimeout(handle: TimerHandle): void {
    handle.dispose();
  },
};

export interface IntervalJob {
  kind: "interval";
  name: string;
  intervalMs: number;
  /** Run once immediately on start, then on the interval. */
  runOnStart?: boolean | undefined;
  /**
   * After each run, ask for a shorter gap (e.g. a pending monitor transition).
   * Return null/undefined to use the baseline interval.
   */
  nextDelayOverride?: (() => number | null | undefined) | undefined;
  run: () => Promise<void> | void;
}

export interface WallClockJob {
  kind: "wall-clock";
  name: string;
  /** HH:MM strings in the scheduler timezone. Empty list disables the job. */
  times: readonly string[];
  run: () => Promise<void> | void;
}

export type Job = IntervalJob | WallClockJob;

export interface SchedulerOptions {
  jobs: readonly Job[];
  timezone: string;
  logger: Logger;
  clock?: Clock | undefined;
  timers?: SchedulerTimers | undefined;
  /** Guard so a missed wall-clock occurrence is not replayed forever. */
  maxCatchupPerTickMs?: number | undefined;
}

export interface JobStats {
  name: string;
  runs: number;
  failures: number;
  skippedOverlaps: number;
  lastStartedMs: number | null;
  lastFinishedMs: number | null;
  lastError: string | null;
  nextRunMs: number | null;
}

const MIN_GAP_MS = 250;
const DEFAULT_MAX_CATCHUP_MS = 10 * MS_PER_MINUTE;

function parseWallClock(value: string): { hour: number; minute: number } | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

export class Scheduler {
  private readonly jobs: readonly Job[];
  private readonly timezone: string;
  private readonly log: Logger;
  private readonly clock: Clock;
  private readonly timers: SchedulerTimers;
  private readonly maxCatchupMs: number;

  private readonly stats = new Map<string, JobStats>();
  private readonly inFlight = new Set<string>();
  private timer: TimerHandle | null = null;
  private nextByJob = new Map<string, number>();
  private started = false;
  private stopped = false;

  constructor(options: SchedulerOptions) {
    this.jobs = options.jobs;
    this.timezone = options.timezone;
    this.log = options.logger.child({ component: "scheduler" });
    this.clock = options.clock ?? { now: () => Date.now() };
    this.timers = options.timers ?? realTimers;
    this.maxCatchupMs = options.maxCatchupPerTickMs ?? DEFAULT_MAX_CATCHUP_MS;
    for (const job of this.jobs) {
      this.stats.set(job.name, {
        name: job.name,
        runs: 0,
        failures: 0,
        skippedOverlaps: 0,
        lastStartedMs: null,
        lastFinishedMs: null,
        lastError: null,
        nextRunMs: null,
      });
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    const now = this.clock.now();
    for (const job of this.jobs) {
      if (job.kind === "interval") {
        if (job.runOnStart !== false) {
          this.nextByJob.set(job.name, now);
        } else {
          this.nextByJob.set(job.name, now + job.intervalMs);
        }
      } else {
        this.scheduleNextWallClock(job, now);
      }
    }
    this.log.info("scheduler started", {
      jobs: this.jobs.map((j) => j.name).join(", "),
      timezone: this.timezone,
    });
    this.arm(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      this.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    this.log.info("scheduler stopped", {
      jobs: this.snapshot().map((s) => `${s.name}:${s.runs}`),
    });
  }

  snapshot(): JobStats[] {
    return [...this.stats.values()].map((s) => ({ ...s }));
  }

  /** Force a job to run now, outside its schedule. Used by `/status refresh`. */
  async trigger(name: string): Promise<boolean> {
    const job = this.jobs.find((j) => j.name === name);
    if (!job) return false;
    await this.execute(job);
    return true;
  }

  private scheduleNextWallClock(job: WallClockJob, now: number): void {
    let best: number | null = null;
    for (const raw of job.times) {
      const parsed = parseWallClock(raw);
      if (!parsed) {
        this.log.warn("ignoring malformed wall-clock time", { job: job.name, value: raw });
        continue;
      }
      const candidate = nextWallClock(now, this.timezone, parsed.hour, parsed.minute);
      if (best === null || candidate < best) best = candidate;
    }
    if (best !== null) {
      this.nextByJob.set(job.name, best);
    } else {
      this.nextByJob.delete(job.name);
    }
  }

  private arm(delayMs: number): void {
    if (this.stopped) return;
    const delay = Math.max(MIN_GAP_MS, Math.min(delayMs, 2_147_000_000));
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => {
      void this.tick();
    }, delay);
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const now = this.clock.now();
    let earliest = Number.POSITIVE_INFINITY;

    for (const job of this.jobs) {
      const next = this.nextByJob.get(job.name);
      if (next === undefined || next === null) continue;
      if (next > now) {
        earliest = Math.min(earliest, next);
        continue;
      }
      await this.execute(job);
      const after = this.clock.now();
      if (job.kind === "interval") {
        const override = job.nextDelayOverride?.() ?? null;
        const gap = override !== null && override > 0 ? override : job.intervalMs;
        this.nextByJob.set(job.name, this.clock.now() + gap);
      } else {
        // Only replay a missed wall-clock slot if it is recent; otherwise the
        // process was down for hours and posting a stale digest now is noise.
        const late = after - next;
        this.scheduleNextWallClock(job, this.clock.now());
        if (late > this.maxCatchupMs) {
          this.log.info("skipping stale wall-clock occurrence", {
            job: job.name,
            lateMs: late,
            capMs: this.maxCatchupMs,
          });
        }
      }
      earliest = Math.min(earliest, this.nextByJob.get(job.name) ?? Number.POSITIVE_INFINITY);
    }

    if (!Number.isFinite(earliest)) {
      // Nothing scheduled: idle-check on a coarse cadence so a job that gains a
      // schedule later (config change, wall-clock list refill) still gets picked up.
      earliest = now + 60_000;
    }
    this.arm(earliest - this.clock.now());
  }

  private async execute(job: Job): Promise<void> {
    const stat = this.stats.get(job.name);
    if (this.inFlight.has(job.name)) {
      if (stat) stat.skippedOverlaps += 1;
      this.log.warn("job still running; skipping this tick", { job: job.name });
      return;
    }
    this.inFlight.add(job.name);
    if (stat) {
      stat.runs += 1;
      stat.lastStartedMs = this.clock.now();
    }
    try {
      await job.run();
      if (stat) stat.lastFinishedMs = this.clock.now();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (stat) {
        stat.failures += 1;
        stat.lastError = message;
        stat.lastFinishedMs = this.clock.now();
      }
      // Logged, never rethrown: the loop survives a failing job.
      this.log.error("job failed", { job: job.name, error: message });
    } finally {
      this.inFlight.delete(job.name);
    }
  }
}

/** Convenience: build the job list from resolved config + feature handles. */
export function buildJobs(handlers: {
  statusPoll: () => Promise<void>;
  statusNextDelay: () => number | null;
  /** Feature E: ITK live watch (active probes, separate from Kuma). */
  itkPoll: () => Promise<void>;
  itkNextDelay: () => number | null;
  securitySync: () => Promise<void>;
  securityDigest: () => Promise<void>;
  repoWeekly: () => Promise<void>;
  dailyPost: () => Promise<void>;
  timings: {
    statusPollIntervalMs: number;
    itkIntervalMs: number;
    securityPollIntervalMs: number;
    securityDigestTimes: readonly string[];
    repoTimes: readonly string[];
    dailyTimes: readonly string[];
  };
  enabled: { status: boolean; itk: boolean; security: boolean; repo: boolean; daily: boolean };
}): Job[] {
  const t = handlers.timings;
  const jobs: Job[] = [];
  if (handlers.enabled.status) {
    jobs.push({
      kind: "interval",
      name: "status-poll",
      intervalMs: t.statusPollIntervalMs,
      runOnStart: true,
      nextDelayOverride: handlers.statusNextDelay,
      run: handlers.statusPoll,
    });
  }
  if (handlers.enabled.itk) {
    jobs.push({
      kind: "interval",
      name: "itk-watch",
      intervalMs: t.itkIntervalMs,
      // The startup poll runs explicitly after Discord connects; scheduling an
      // immediate second sweep here would just double the first burst.
      runOnStart: false,
      nextDelayOverride: handlers.itkNextDelay,
      run: handlers.itkPoll,
    });
  }
  if (handlers.enabled.security) {
    jobs.push({
      kind: "interval",
      name: "security-sync",
      intervalMs: t.securityPollIntervalMs,
      runOnStart: true,
      run: handlers.securitySync,
    });
    if (t.securityDigestTimes.length > 0) {
      jobs.push({
        kind: "wall-clock",
        name: "security-digest",
        times: t.securityDigestTimes,
        run: handlers.securityDigest,
      });
    }
  }
  if (handlers.enabled.repo) {
    jobs.push({
      kind: "wall-clock",
      name: "repo-weekly",
      times: t.repoTimes,
      run: handlers.repoWeekly,
    });
  }
  if (handlers.enabled.daily) {
    jobs.push({
      kind: "wall-clock",
      name: "daily-post",
      times: t.dailyTimes,
      run: handlers.dailyPost,
    });
  }
  return jobs;
}
