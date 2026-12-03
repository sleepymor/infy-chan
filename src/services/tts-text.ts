/**
 * Turn a Discord reply into something worth hearing.
 *
 * Chat replies contain markdown, code fences, source URLs, citation markers and
 * custom emoji. Reading any of those aloud is worse than not speaking at all,
 * so the TTS path gets a deliberately conservative plain-text projection.
 */

const SOURCE_FOOTER =
  /(?:^|\n)\s*(?:-{3,}\s*\n\s*)?(?:\*\*)?Sources(?:\*\*)?\s*:\s*[\s\S]*$/i;
const MARKDOWN_LINK = /\[([^\]]+)\]\((?:https?:\/\/)[^)]+\)/gi;
const URL = /https?:\/\/[^\s<>()]+/gi;
const DISCORD_TOKEN = /<@[!&]?\d+>|<#\d+>|<a?:[A-Za-z0-9_]+:\d+>/g;
const CITATION = /\[\d+\]/g;
const EMOJI = /\p{Extended_Pictographic}/gu;

export function prepareTtsText(raw: string, maxChars = 500): string {
  const limit = Math.max(50, Math.min(800, Math.trunc(maxChars)));
  let text = String(raw ?? "");

  // The deterministic source footer is for eyes, not ears.
  text = text.replace(SOURCE_FOOTER, " ");
  text = text.replace(/```[\s\S]*?```/g, " kode ");
  text = text.replace(MARKDOWN_LINK, "$1");
  text = text.replace(URL, " ");
  text = text.replace(DISCORD_TOKEN, " ");
  text = text.replace(CITATION, " ");
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/^\s*#{1,6}\s+/gm, "");
  text = text.replace(/^\s*[-+*>]\s+/gm, "");
  text = text.replace(/^\s*[-*_]{3,}\s*$/gm, " ");
  text = text.replace(/[\\*~_|]/g, " ");
  text = text.replace(/@(everyone|here)\b/gi, " ");
  text = text.replace(EMOJI, " ");
  text = text.replace(/[\u200B-\u200D\uFEFF]/g, " ");
  text = text.replace(/\s+/g, " ").trim();

  if (!/[\p{L}\p{N}]/u.test(text)) return "";
  if (text.length <= limit) return text;

  const cut = text.slice(0, limit).trimEnd();
  const sentenceEnd = Math.max(
    cut.lastIndexOf(". "),
    cut.lastIndexOf("? "),
    cut.lastIndexOf("! "),
  );
  return (sentenceEnd >= Math.floor(limit * 0.55) ? cut.slice(0, sentenceEnd + 1) : cut).trim();
}
