/**
 * Decide whether a mention needs the web, without asking the 4B model to be a
 * reliable tool router.
 *
 * High-confidence current-info phrases and explicit commands are handled here.
 * Ambiguous questions can still ask for a search through the `SEARCH:` marker
 * in the mention prompt; that path is best-effort, not the security boundary.
 */

export type WebIntent =
  | { kind: "url"; url: string }
  | { kind: "search"; query: string; reason: "explicit" | "recency" };

const URL_RE = /https?:\/\/[^\s<>"'`]+/i;
const EXPLICIT_RE =
  /^(?:search|google|cari|carikan|telusuri|look\s*up|cek\s+web|web\s*search)(?:\s*[:\-]\s*|\s+)(.+)$/i;
const WEB_PREFIX_RE = /^\?web\s+(.+)$/i;
const RECENCY_RE =
  /\b(latest|newest|current|currently|today|tonight|this\s+(?:week|month|year)|recent|recently|news|breaking|up[- ]?to[- ]?date|terbaru|terkini|sekarang|kini|hari\s+ini|minggu\s+ini)\b/i;
const WHATS_NEW_RE = /\bwhat'?s\s+new\b/i;
const WHO_WON_RE = /\bwho\s+won\b/i;
const GENERIC_FOLLOW_UP_RE =
  /^(?:any|latest|new|more|update|updates|news|what'?s\s+new|terbaru|ada\s+apa|gimana\s+sekarang)\??$/i;

function cleanText(value: string): string {
  return value
    .replace(/<@!?\d+>/g, " ")
    .replace(/<@&\d+>/g, " ")
    .replace(/<#\d+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripTrailingPunctuation(value: string): string {
  return value.replace(/[),.;:!?]+$/g, "").trim();
}

function removeFiller(value: string): string {
  return value
    .replace(/^(?:please|tolong|can\s+you|could\s+you|would\s+you|bisa\s+kamu|bisakah\s+kamu)\s+/i, "")
    .replace(/^(?:search|google|cari|carikan|telusuri|look\s*up|cek\s+web|web\s*search)\s*[:\-]?\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function priorTopic(priorQuestion: string | undefined): string {
  if (!priorQuestion) return "";
  // Context is passed as "Name: message"; keep only the message.
  return cleanText(priorQuestion.replace(/^[^:]{1,80}:\s*/, "")).slice(0, 240);
}

function disambiguate(query: string): string {
  // "Rust" is both a programming language and a survival game. In an
  // informatics server the language is the likely meaning, but never override
  // an explicit game/server question.
  if (/\brust\b/i.test(query) && !/\b(game|facepunch|steam|server|console|xbox|playstation|rustdesk)\b/i.test(query)) {
    if (!/\brust\s+programming\s+language\b/i.test(query)) {
      query = query.replace(/\brust\b/i, "Rust programming language");
    }
    if (/\b(latest|current|newest|recent|news|update|release)\b/i.test(query)) {
      if (/\brelease notes\b/i.test(query)) {
        if (!/\bofficial\b/i.test(query)) {
          query = query.replace(/\brelease notes\b/i, "official release notes");
        }
      } else {
        query = `${query} official release notes`;
      }
    }
  }
  return query;
}

function buildQuery(question: string, priorQuestion: string | undefined, addYear: boolean): string {
  let query = removeFiller(cleanText(question)).replace(/[?!.]+$/g, "").trim();
  const words = query.split(/\s+/).filter(Boolean);
  const previous = priorTopic(priorQuestion);
  if (previous && (words.length <= 2 || GENERIC_FOLLOW_UP_RE.test(query))) {
    query = `${previous} ${query}`.trim();
  }
  query = disambiguate(query);
  if (addYear && !/\b20\d{2}\b/.test(query) && !/\b19\d{2}\b/.test(query)) {
    query = `${query} ${new Date().getFullYear()}`;
  }
  return query.slice(0, 300).trim();
}

/**
 * `auto: false` leaves only explicit commands and URLs; it does not turn the
 * recency heuristic off for a follow-up that contains a URL.
 */
export function detectWebIntent(
  question: string,
  priorQuestion?: string | undefined,
  options: { auto?: boolean } = {},
): WebIntent | null {
  const text = cleanText(question);
  if (text.length === 0) return null;

  const urlMatch = text.match(URL_RE);
  if (urlMatch?.[0]) {
    return { kind: "url", url: stripTrailingPunctuation(urlMatch[0]) };
  }

  const explicit = text.match(EXPLICIT_RE) ?? text.match(WEB_PREFIX_RE);
  if (explicit?.[1]) {
    const query = buildQuery(explicit[1], priorQuestion, false);
    return query.length > 0 ? { kind: "search", query, reason: "explicit" } : null;
  }

  if (options.auto === false) return null;
  if (!RECENCY_RE.test(text) && !WHATS_NEW_RE.test(text) && !WHO_WON_RE.test(text)) return null;

  const query = buildQuery(text, priorQuestion, true);
  return query.length > 0 ? { kind: "search", query, reason: "recency" } : null;
}

/** Parse the optional model-generated search request; null means answer normally. */
export function parseSearchMarker(answer: string): string | null {
  const firstLine = answer.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const match = firstLine.match(/^SEARCH\s*:\s*(.{1,300})$/i);
  const query = match?.[1]?.trim();
  return query && query.length > 0 ? query : null;
}
