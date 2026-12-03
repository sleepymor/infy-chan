/**
 * Personality + utilities — deterministic, curated, and sniff-free.
 *
 * What this deliberately is not: a chatbot. There is no natural-language
 * processing, no message listener, no `GuildMessages` intent. The bot only ever
 * responds to explicit slash commands, which keeps the privacy surface minimal
 * and the behaviour predictable.
 *
 * Everything here is pure and seeded: the same user on the same day gets the same
 * quiz question and the same daily line, so a restart never reshuffles someone's
 * "question of the day" and a test can assert exact output.
 */

import { SeededRng, hashSeed } from "../utils/rng.ts";
import { clamp, escapeDiscord } from "../utils/format.ts";
import { dayKeyInZone } from "../utils/time.ts";

// ---------------------------------------------------------------------------
// GPA / unit conversion — the two things an Informatics student actually asks
// a bot at 02:00. Pure functions, exact, unit-tested.
// ---------------------------------------------------------------------------

/** Indonesian 4.0 scale. Accepts "A", "A-", "B+", "AB" (4.0), "E" (1.0). */
export const GRADE_POINTS: Readonly<Record<string, number>> = {
  A: 4.0,
  "A-": 3.7,
  "B+": 3.3,
  B: 3.0,
  "B-": 2.7,
  "C+": 2.3,
  C: 2.0,
  "C-": 1.7,
  D: 1.0,
  E: 0.0,
  // Letters used by some ITK courses.
  AB: 4.0,
  O: 4.0,
};

export interface GradeInput {
  grade: string;
  credits: number;
}

export interface GpaResult {
  gpa: number;
  totalCredits: number;
  totalPoints: number;
  invalid: string[];
}

/** Weighted mean of grade points over course credits. Rounded to 2 decimals, truncated-not-rounded up. */
export function computeGpa(entries: readonly GradeInput[]): GpaResult {
  const invalid: string[] = [];
  let totalPoints = 0;
  let totalCredits = 0;
  for (const entry of entries) {
    const key = entry.grade.trim().toUpperCase();
    const points = GRADE_POINTS[key];
    if (points === undefined) {
      invalid.push(entry.grade.trim());
      continue;
    }
    if (!Number.isFinite(entry.credits) || entry.credits <= 0) {
      invalid.push(`${entry.grade.trim()} (credits: ${String(entry.credits)})`);
      continue;
    }
    totalPoints += points * entry.credits;
    totalCredits += entry.credits;
  }
  const raw = totalCredits > 0 ? totalPoints / totalCredits : 0;
  // Truncate to 2 decimals: rounding 3.996 up to 4.00 would overstate a real GPA.
  const gpa = Math.floor(raw * 100) / 100;
  return { gpa, totalCredits, totalPoints, invalid };
}

export interface UnitConversion {
  value: number;
  from: string;
  to: string;
  result: number;
  label: string;
}

export class UnitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnitError";
  }
}

const DATA_UNITS: Readonly<Record<string, number>> = {
  b: 1 / 8,
  byte: 1 / 8,
  bytes: 1 / 8,
  kb: 1024 / 8,
  kib: 1024 / 8,
  mb: 1024 ** 2 / 8,
  mib: 1024 ** 2 / 8,
  gb: 1024 ** 3 / 8,
  gib: 1024 ** 3 / 8,
  tb: 1024 ** 4 / 8,
  tib: 1024 ** 4 / 8,
  kbit: 1024,
  mbit: 1024 ** 2,
  gbit: 1024 ** 3,
  kbps: 1024 / 8,
  mbps: 1024 ** 2 / 8,
  gbps: 1024 ** 3 / 8,
};

const LENGTH: Readonly<Record<string, number>> = {
  mm: 0.001,
  cm: 0.01,
  m: 1,
  km: 1000,
  in: 0.0254,
  ft: 0.3048,
  yd: 0.9144,
  mi: 1609.344,
};

const MASS: Readonly<Record<string, number>> = {
  mg: 0.000001,
  g: 0.001,
  kg: 1,
  t: 1000,
  oz: 0.028349523125,
  lb: 0.45359237,
};

const TIME_UNITS: Readonly<Record<string, number>> = {
  ms: 0.001,
  s: 1,
  sec: 1,
  min: 60,
  h: 3600,
  hour: 3600,
  d: 86400,
  day: 86400,
  wk: 604800,
  week: 604800,
};

const TEMPERATURE = new Set(["c", "celsius", "f", "fahrenheit", "k", "kelvin"]);

interface UnitFamily {
  table: Readonly<Record<string, number>>;
  kind: "linear" | "temperature";
  label: string;
}

const FAMILIES: UnitFamily[] = [
  { table: DATA_UNITS, kind: "linear", label: "data" },
  { table: LENGTH, kind: "linear", label: "length" },
  { table: MASS, kind: "linear", label: "mass" },
  { table: TIME_UNITS, kind: "linear", label: "time" },
];

function normalizeUnit(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "");
}

function findFamily(unit: string): UnitFamily | null {
  for (const family of FAMILIES) {
    if (family.table[unit] !== undefined) return family;
  }
  return null;
}

function convertTemperature(value: number, from: string, to: string): number {
  // Normalise to Celsius first, then out to the target. Kelvin below zero is
  // physically impossible but we report the arithmetic rather than hiding it.
  let celsius = value;
  if (from === "f" || from === "fahrenheit") celsius = ((value - 32) * 5) / 9;
  else if (from === "k" || from === "kelvin") celsius = value - 273.15;
  if (to === "f" || to === "fahrenheit") return (celsius * 9) / 5 + 32;
  if (to === "k" || to === "kelvin") return celsius + 273.15;
  return celsius;
}

/** Convert a numeric value between compatible units. Throws UnitError on nonsense. */
export function convert(value: number, from: string, to: string): UnitConversion {
  if (!Number.isFinite(value)) throw new UnitError(`\`${from}\` needs a numeric value, got \`${String(value)}\`.`);
  const f = normalizeUnit(from);
  const t = normalizeUnit(to);
  if (f.length === 0 || t.length === 0) throw new UnitError("Both a source and a target unit are required.");

  if (TEMPERATURE.has(f) || TEMPERATURE.has(t)) {
    if (!TEMPERATURE.has(f) || !TEMPERATURE.has(t)) {
      throw new UnitError(`Cannot convert ${f} → ${t}: temperature needs both sides to be °C, °F, or K.`);
    }
    return { value, from: f, to: t, result: round6(convertTemperature(value, f, t)), label: "temperature" };
  }

  const familyFrom = findFamily(f);
  const familyTo = findFamily(t);
  if (!familyFrom) throw new UnitError(`Unknown unit \`${from}\`. Try KB, MB, GB, Mbps, km, mi, kg, lb, ms, h, d.`);
  if (!familyTo) throw new UnitError(`Unknown unit \`${to}\`.`);
  if (familyFrom !== familyTo) {
    throw new UnitError(`Cannot convert ${f} (${familyFrom.label}) → ${t} (${familyTo.label}): different dimensions.`);
  }
  const base = value * (familyFrom.table[f] ?? 0);
  const result = base / (familyTo.table[t] ?? 1);
  return { value, from: f, to: t, result: round6(result), label: familyFrom.label };
}

function round6(value: number): number {
  if (!Number.isFinite(value)) return value;
  const abs = Math.abs(value);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 4 : 8;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Parse "1.5 gb to mb" / "100km in mi" / "3 h -> min". */
export function parseConversion(input: string): { value: number; from: string; to: string } | null {
  const m = /^\s*(-?\d+(?:[.,]\d+)?)\s*([A-Za-z°][A-Za-z0-9°.²³]*)\s*(?:to|in|→|->|=)\s*([A-Za-z°][A-Za-z0-9°.²³]*)\s*$/i.exec(
    input,
  );
  if (!m) return null;
  const value = Number((m[1] ?? "").replace(",", "."));
  if (!Number.isFinite(value)) return null;
  return { value, from: m[2] ?? "", to: m[3] ?? "" };
}

// ---------------------------------------------------------------------------
// Quiz — curated, seeded, no network.
// ---------------------------------------------------------------------------

export interface QuizQuestion {
  id: string;
  category: string;
  prompt: string;
  options: readonly string[];
  /** Index into `options`. */
  answer: number;
  explanation: string;
}

export interface QuizCard {
  question: QuizQuestion;
  /** Letter labels A/B/C/D for display. */
  labels: string[];
}

const LETTERS = ["A", "B", "C", "D", "E"];

/** Deterministic question for a user on a given day: same seed → same card. */
export function quizCardFor(questions: readonly QuizQuestion[], userId: string, dayKey: string): QuizCard | null {
  if (questions.length === 0) return null;
  const rng = new SeededRng(hashSeed(`${userId}:${dayKey}`));
  const question = questions[rng.int(questions.length)];
  if (!question) return null;
  return { question, labels: question.options.map((_o, i) => LETTERS[i] ?? String(i + 1)) };
}

/** Grade an answer letter ("A".."D") or 1-based index. */
export function gradeQuiz(question: QuizQuestion, answer: string): { correct: boolean; chosenIndex: number | null } {
  const raw = answer.trim().toUpperCase();
  const byLetter = LETTERS.indexOf(raw);
  if (byLetter >= 0) return { correct: byLetter === question.answer, chosenIndex: byLetter };
  const byNumber = Number(raw);
  if (Number.isInteger(byNumber) && byNumber >= 1 && byNumber <= question.options.length) {
    return { correct: byNumber - 1 === question.answer, chosenIndex: byNumber - 1 };
  }
  const byText = question.options.findIndex((o) => o.trim().toLowerCase() === raw.toLowerCase());
  if (byText >= 0) return { correct: byText === question.answer, chosenIndex: byText };
  return { correct: false, chosenIndex: null };
}

export interface QuizProgress {
  score: number;
  answered: number;
  correct: number;
  streak: number;
  bestStreak: number;
}

/** Apply one answer to progress. Pure — the repository persists the result. */
export function applyQuizAnswer(progress: QuizProgress, correct: boolean): QuizProgress {
  const streak = correct ? progress.streak + 1 : 0;
  return {
    score: progress.score + (correct ? 10 + Math.min(streak, 5) : 0),
    answered: progress.answered + 1,
    correct: progress.correct + (correct ? 1 : 0),
    streak,
    bestStreak: Math.max(progress.bestStreak, streak),
  };
}

// ---------------------------------------------------------------------------
// Daily line — curated, seeded by day, never generated.
// ---------------------------------------------------------------------------

export interface DailyLine {
  text: string;
  source: string;
}

/** Pick today's line deterministically from the day key + timezone. */
export function dailyLineFor(lines: readonly DailyLine[], timeZone: string, nowMs: number): DailyLine | null {
  if (lines.length === 0) return null;
  const key = dayKeyInZone(nowMs, timeZone);
  const rng = new SeededRng(hashSeed(key));
  return lines[rng.int(lines.length)] ?? null;
}

/** Small talk replies for `/about` and the personality flourish. Curated only. */
export function flavorReply(kind: "greet" | "thanks" | "shrug" | "think", userId: string, nowMs: number): string {
  const pool = FLAVOR[kind];
  const rng = new SeededRng(hashSeed(`${kind}:${userId}:${Math.floor(nowMs / 3_600_000)}`));
  return escapeDiscord(rng.pick(pool) ?? "…");
}

const FLAVOR: Readonly<Record<"greet" | "thanks" | "shrug" | "think", readonly string[]>> = {
  greet: [
    "Hai! Infy-chan here. Status, security radar, or a repo to read this week?",
    "Hello. I only answer slash commands — I am not listening to chat, on purpose.",
    "Yo. Nothing is on fire as far as I can tell, which is my favourite state.",
    "Hi! Ask me `/status` first, `/quiz` second.",
  ],
  thanks: [
    "Anytime. That is what I am here for.",
    "No problem — ping me if a service goes sideways.",
    "Happy to help. Read the code, not the docs, when they disagree.",
  ],
  shrug: [
    "Could be a config issue, could be a DNS issue. It is usually DNS.",
    "Reproduce it first, then theorise.",
    "I do not know either, and I would rather say so than guess.",
  ],
  think: [
    "Checking the actual state, not what the last deploy claimed.",
    "Give me a moment — I read the real response before I answer.",
    "Deterministic answer beats a confident guess.",
  ],
};

/** Help text for `/help`, generated from the command registry so it cannot drift. */
export function helpLines(commands: readonly { name: string; description: string }[]): string[] {
  return commands.map((c) => `\`/${c.name}\` — ${c.description}`);
}

export function truncateForDiscord(text: string, max = 1800): string {
  return clamp(text, max);
}
