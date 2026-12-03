/**
 * Discord-facing formatting and escaping helpers.
 */

/** Escape every Discord markdown/control sequence in untrusted text. */
export function escapeDiscord(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/([`*_~|>])/g, "\\$1")
    .replace(/\[(.+?)\]\((.+?)\)/g, "\\[$1]\\($2\\)")
    .replace(/@(everyone|here|here now)/gi, "@\u200b$1");
}

/** Neutralise mention and channel-syntax injection in bot-authored text. */
export function sanitizeMentionText(text: string): string {
  return text
    .replace(/@(everyone|here)/gi, "@\u200b$1")
    .replace(/<(@|#|!)[^>]*>/gi, "<\u200b$1$2>");
}

/**
 * Sanitise model- or upstream-authored prose for an embed.
 *
 * Unlike `sanitizeMentionText`, this preserves the surrounding text: a literal
 * `<@123>` becomes `<\u200b@123>` (unrenderable) instead of being truncated to
 * `<\u200b@`. Markdown is left alone because narration is meant to read as
 * prose, not as an escaped code block.
 *
 * Always returns a trimmed, length-clamped string; an empty result means the
 * caller should fall back to its deterministic text.
 */
export function sanitizeProse(text: string, max = 600): string {
  const cleaned = text
    // Control characters break embeds; keep newlines and tabs.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    // @everyone / @here must never render, whatever the source.
    .replace(/@(everyone|here)\b/gi, "@\u200b$1")
    // User, role, channel and slash-command mentions.
    .replace(/<(@[!&]?|#)([^>]*)>/g, "<\u200b$1$2>")
    // Collapse runs of blank lines so a chatty model cannot waste embed space.
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return clamp(cleaned, max);
}

/** Clamp a string to Discord's field/value limits, adding an ellipsis when cut. */
export function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return text.slice(0, max);
  return `${text.slice(0, max - 1)}…`;
}

/** Wrap a URL as a Discord masked link, sanitising the display text. */
export function maskLink(url: string, label: string): string {
  return `[${sanitizeMentionText(label)}](${url})`;
}

/** Bare angle-bracket URL so Discord does not embed it. */
export function hideEmbed(url: string): string {
  return `<${url}>`;
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat("en-US").format(value);
}

/** Compact star counts: 1234 -> "1.2k". */
export function compactNumber(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(1)}M`;
}

const STATUS_EMOJI: Record<string, string> = {
  up: "🟢",
  down: "🔴",
  degraded: "🟡",
  maintenance: "⚪",
  pending: "🟠",
  unknown: "❓",
  stale: "🌫️",
  unreachable: "⛔",
};

export function statusEmoji(state: string): string {
  return STATUS_EMOJI[state] ?? "❔";
}

/** Split a long message into chunks under Discord's 2000-char per-message cap. */
export function chunkText(text: string, max = 1900): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) out.push(rest);
  return out;
}
