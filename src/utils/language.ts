/**
 * Small, deterministic language router.
 *
 * The bot is bilingual by design, but the local 4B model mirrors the persona's
 * Indonesian examples unless the prompt states the target language explicitly.
 * This is intentionally a heuristic, not a full language detector: a handful of
 * unmistakable Indonesian function words is enough to choose the Indonesian
 * voice/reply language, while everything else defaults to English.
 */

export type ReplyLanguage = "id" | "en";

const INDONESIAN_WORDS =
  /\b(apa|apakah|bagaimana|gimana|kenapa|mengapa|kapan|siapa|dimana|berapa|bisa|tolong|jelaskan|terbaru|terkini|sekarang|hari|minggu|bulan|tahun|aku|kamu|dong|sih|nggak|tidak|belum|sudah|adalah|yang|untuk|dari|dengan|atau|kalau|jika|kok|halo|hai|selamat|terima|kasih|maaf|mohon|silakan)\b/i;

export function detectTextLanguage(text: string): ReplyLanguage {
  return INDONESIAN_WORDS.test(text) ? "id" : "en";
}
