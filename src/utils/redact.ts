/**
 * Secret redaction helpers.
 *
 * Rule: nothing that looks like a credential ever reaches a log line, an error
 * message, or a report. Redaction happens at the logging boundary, not at the
 * call sites, so a future contributor cannot accidentally bypass it.
 */

const SECRET_SUBSTRINGS = [
  "token",
  "secret",
  "password",
  "passwd",
  "apikey",
  "api_key",
  "authorization",
  "auth",
  "credential",
  "privatekey",
  "private_key",
  "webhook",
  "sessiontoken",
  "cookie",
] as const;

/** Literal env-var names that are always secrets, regardless of substring matching. */
const EXACT_SECRET_NAMES = new Set(["INFY_DISCORD_TOKEN", "INFY_NVD_API_KEY", "INFY_GITHUB_TOKEN"]);

export function isSecretName(name: string): boolean {
  if (EXACT_SECRET_NAMES.has(name)) return true;
  const lower = name.toLowerCase().replace(/[-_.]/g, "_");
  return SECRET_SUBSTRINGS.some((needle) => lower.includes(needle));
}

export function redactValue(value: string): string {
  const len = value.length;
  if (len === 0) return "<empty>";
  if (len <= 4) return "<set:len>";
  // Never reveal more than the fact that something long-ish is present.
  return `<redacted:len=${len}>`;
}

/** Redact a flat key/value map (env vars, config objects). */
export function redactMap(input: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    out[key] = isSecretName(key) ? redactValue(value) : value;
  }
  return out;
}

/**
 * Scrub secret-looking substrings out of free text (exception messages, upstream
 * error bodies). Used as a last-resort net for anything we do not control.
 */
export function scrubText(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < 6) continue; // too short to match safely
    out = out.split(secret).join(redactValue(secret));
  }
  return out;
}

/**
 * Extract bearer/header material from a URL or header blob so it can be scrubbed.
 * Deliberately conservative: only returns values that look like credentials.
 */
export function collectSecretCandidates(values: readonly (string | undefined)[]): string[] {
  const out = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    // Every caller passes a known credential (bot token, NVD key, GitHub token),
    // so the literal value is always safe and necessary to scrub. Without this,
    // an API key embedded in an upstream error URL would survive in logs.
    const trimmed = value.trim();
    if (trimmed.length >= 6) out.add(trimmed);
    // Discord bot tokens are three base64-ish segments separated by dots.
    const m = trimmed.match(/\b[MN][A-Za-z0-9_-]{23,26}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,120}\b/g);
    if (m) for (const token of m) out.add(token);
  }
  return [...out];
}
