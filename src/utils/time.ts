/**
 * Time helpers. Internal storage is always UTC epoch milliseconds; formatting
 * converts at the presentation edge.
 */

export const MS_PER_SECOND = 1000;
export const MS_PER_MINUTE = 60 * MS_PER_SECOND;
export const MS_PER_HOUR = 60 * MS_PER_MINUTE;
export const MS_PER_DAY = 24 * MS_PER_HOUR;
export const MS_PER_WEEK = 7 * MS_PER_DAY;

export interface Clock {
  now(): number;
}

/** Injectable clock so tests never depend on wall time. */
export const systemClock: Clock = {
  now: () => Date.now(),
};

export class FixedClock implements Clock {
  private current: number;

  constructor(startMs: number) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  set(ms: number): void {
    this.current = ms;
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

export function toIso(ms: number): string {
  return new Date(ms).toISOString();
}

export function formatUtc(ms: number): string {
  return toIso(ms).replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

/**
 * Format an instant in a target IANA timezone. Uses Intl, which ships with the
 * ICU data in the Node.js build on this host — no timezone package dependency.
 */
export function formatInZone(ms: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(ms));
  const pick = (type: string): string => parts.find((p) => p.type === type)?.value ?? "00";
  const hour = pick("hour") === "24" ? "00" : pick("hour");
  return `${pick("year")}-${pick("month")}-${pick("day")} ${hour}:${pick("minute")}:${pick("second")}`;
}

export function zoneAbbr(timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    timeZoneName: "shortOffset",
  }).formatToParts(new Date(Date.now()));
  return parts.find((p) => p.type === "timeZoneName")?.value ?? timeZone;
}

/** Human duration such as "3d 4h", "12m 5s", "250ms". */
export function humanDuration(ms: number): string {
  const abs = Math.abs(Math.trunc(ms));
  const d = Math.floor(abs / MS_PER_DAY);
  const h = Math.floor((abs % MS_PER_DAY) / MS_PER_HOUR);
  const m = Math.floor((abs % MS_PER_HOUR) / MS_PER_MINUTE);
  const s = Math.floor((abs % MS_PER_MINUTE) / MS_PER_SECOND);
  const msRest = abs % MS_PER_SECOND;
  const units: Array<[number, string]> = [
    [d, "d"],
    [h, "h"],
    [m, "m"],
    [s, "s"],
    [msRest, "ms"],
  ];
  const out = units.filter(([v]) => v > 0).slice(0, 2).map(([v, u]) => `${v}${u}`);
  if (out.length === 0) return "0ms";
  return (ms < 0 ? "-" : "") + out.join(" ");
}

/** Relative label for "how long ago", coarse on purpose. */
export function timeAgo(nowMs: number, thenMs: number): string {
  const delta = nowMs - thenMs;
  if (delta < 0) return "in the future";
  if (delta < MS_PER_MINUTE) return "just now";
  if (delta < MS_PER_HOUR) return `${Math.floor(delta / MS_PER_MINUTE)}m ago`;
  if (delta < MS_PER_DAY) return `${Math.floor(delta / MS_PER_HOUR)}h ago`;
  return `${Math.floor(delta / MS_PER_DAY)}d ago`;
}

/** ISO-8601 week key, e.g. 2026-W44. Used for idempotent weekly publications. */
export function isoWeekKey(ms: number): string {
  const date = new Date(ms);
  const target = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const dayNumber = (date.getUTCDay() + 6) % 7; // Monday = 0
  const thursday = target + (3 - dayNumber) * MS_PER_DAY;
  const thursdayDate = new Date(thursday);
  const firstThursday = Date.UTC(thursdayDate.getUTCFullYear(), 0, 4);
  const firstDayNumber = new Date(firstThursday).getUTCDay();
  const week1Monday = firstThursday - ((firstDayNumber + 6) % 7) * MS_PER_DAY;
  const week = 1 + Math.round((thursday - week1Monday) / MS_PER_WEEK);
  return `${thursdayDate.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Hour-resolution bucket key for digest idempotency, e.g. 2026-10-26T14. */
export function hourKey(ms: number): string {
  return toIso(ms).slice(0, 13);
}

/** Day-resolution bucket key in a timezone, e.g. 2026-10-26. */
export function dayKeyInZone(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
}

/**
 * Offset of `timeZone` from UTC at instant `ms`, in milliseconds.
 * positive = ahead of UTC (Asia/Makassar = +8h).
 */
export function tzOffsetMs(ms: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = dtf.formatToParts(new Date(ms));
  const grab = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value ?? "0");
  const asUtc = Date.UTC(
    grab("year"),
    grab("month") - 1,
    grab("day"),
    grab("hour") === 24 ? 0 : grab("hour"),
    grab("minute"),
    grab("second"),
  );
  // Round to the second so DST-free zones give a stable whole-minute offset.
  return asUtc - Math.floor(ms / MS_PER_SECOND) * MS_PER_SECOND;
}

/**
 * UTC instant of local midnight for `ms` in `timeZone`.
 *
 * Used to scope "today's messages" context in the configured timezone rather
 * than UTC. Resolves the offset at the candidate instant so DST boundaries do
 * not shift the boundary by an hour.
 */
export function startOfDayInZone(ms: number, timeZone: string): number {
  const offsetHere = tzOffsetMs(ms, timeZone);
  const localNow = ms + offsetHere;
  const localMidnight = Math.floor(localNow / MS_PER_DAY) * MS_PER_DAY;
  // The offset at midnight may differ from the offset now (DST); refine once.
  const guessUtc = localMidnight - offsetHere;
  return localMidnight - tzOffsetMs(guessUtc, timeZone);
}

/**
 * Next instant at which a wall-clock time (hh:mm) occurs in `timeZone`, strictly
 * after `afterMs`. Resolves the timezone offset per candidate so DST shifts and
 * zones with odd offsets stay correct. Used for the weekly/daily schedules.
 */
export function nextWallClock(afterMs: number, timeZone: string, hour: number, minute: number): number {
  const offsetHere = tzOffsetMs(afterMs, timeZone);
  const localNow = afterMs + offsetHere;
  const localMidnight = Math.floor(localNow / MS_PER_DAY) * MS_PER_DAY;
  for (let day = 0; day <= 2; day += 1) {
    const candidateLocal = localMidnight + day * MS_PER_DAY + hour * MS_PER_HOUR + minute * MS_PER_MINUTE;
    // The offset at the candidate differs from the offset now; recompute against
    // the UTC instant implied by the candidate's own local wall time.
    const guessUtc = candidateLocal - offsetHere;
    const refinedUtc = candidateLocal - tzOffsetMs(guessUtc, timeZone);
    if (refinedUtc > afterMs) return refinedUtc;
  }
  return afterMs + MS_PER_DAY;
}
