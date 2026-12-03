/**
 * RAG (retrieval-augmented generation) service built on top of the local Crawl API
 * and SQLite FTS5.
 *
 * Flow:
 *  1. `ingestUrl` fetches a page via Crawl API, splits its text into overlapping
 *     chunks, and stores them in SQLite with an FTS5 index.
 *  2. `search` runs the user's query against FTS5 and returns the top matching
 *     chunks with their source URLs.
 *  3. `prepareContext` formats the top chunks into a bounded context string for
 *     the LLM, including a deterministic source list.
 *
 * Crawl API owns the browser; Infy-chan only sends URLs/queries and consumes
 * normalised JSON. No HTML ever enters the bot. All failures degrade gracefully
 * to "couldn't retrieve" — the bot never blocks on RAG.
 */

import type { CrawlApiClient, CrawlPage, WebSearchResult } from "../services/crawl-api.ts";
import type { Logger } from "../utils/logger.ts";
import { RagRepository } from "../database/rag-repo.ts";
import type { RagSearchResult } from "../database/rag-repo.ts";
import { checkPublicHttpUrl } from "../utils/url-safety.ts";

export interface RagContext {
  chunks: Array<{ url: string; title: string; content: string }>;
  sources: Array<{ url: string; title: string }>;
}

export interface RagOptions {
  crawl: CrawlApiClient;
  repo: RagRepository;
  logger: Logger;
  /** Max characters per chunk. */
  chunkChars: number;
  /** Overlap between adjacent chunks in characters. */
  chunkOverlap: number;
  /** Max chunks to return per search. */
  maxChunks: number;
  /** Max total context characters sent to the model. */
  maxContextChars: number;
}

function cleanText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Split text into overlapping chunks of roughly `chunkChars` characters. */
function chunkText(text: string, chunkChars: number, overlap: number): Array<{ content: string; charStart: number; charEnd: number }> {
  const chunks: Array<{ content: string; charStart: number; charEnd: number }> = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + chunkChars, text.length);
    // Try to break at a sentence or paragraph boundary near the end.
    if (end < text.length) {
      const paragraphBreak = text.lastIndexOf("\n\n", end - 1);
      const sentenceBreak = Math.max(
        text.lastIndexOf(". ", end - 1),
        text.lastIndexOf("! ", end - 1),
        text.lastIndexOf("? ", end - 1),
      );
      const breakIdx = Math.max(paragraphBreak, sentenceBreak);
      if (breakIdx > start && breakIdx >= start + chunkChars / 2) {
        end = breakIdx + 1;
      }
    }
    const content = text.slice(start, end).trim();
    if (content.length > 0) {
      chunks.push({ content, charStart: start, charEnd: end });
    }
    if (end >= text.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

export class RagService {
  private readonly crawl: CrawlApiClient;
  private readonly repo: RagRepository;
  private readonly log: Logger;
  private readonly options: RagOptions;

  constructor(options: RagOptions) {
    this.crawl = options.crawl;
    this.repo = options.repo;
    this.log = options.logger.child({ component: "rag" });
    this.options = options;
  }

  /** Crawl a URL, chunk it, and replace any existing index for that URL. */
  async ingestUrl(rawUrl: string): Promise<{ url: string; title: string; chunks: number } | null> {
    const checked = await checkPublicHttpUrl(rawUrl);
    if (!checked.ok) {
      this.log.warn("rag: URL rejected", { urlLength: rawUrl.length, reason: checked.reason });
      return null;
    }
    const url = checked.url.toString();

    let page: CrawlPage | null;
    try {
      page = await this.crawl.scrape(url);
    } catch (error) {
      this.log.warn("rag: scrape failed", { url, error: error instanceof Error ? error.message : String(error) });
      return null;
    }
    if (!page) return null;

    const text = cleanText(page.text);
    if (text.length === 0) return null;

    const chunks = chunkText(text, this.options.chunkChars, this.options.chunkOverlap);
    if (chunks.length === 0) return null;

    const fetchedMs = Date.now();
    this.repo.upsertDocument(url, page.title || url, fetchedMs);
    this.repo.replaceChunks(
      url,
      chunks.map((c, i) => ({ chunkIndex: i, content: c.content, charStart: c.charStart, charEnd: c.charEnd })),
    );

    this.log.info("rag: ingested", { url, chunks: chunks.length, chars: text.length });
    return { url, title: page.title || url, chunks: chunks.length };
  }

  /** Run a DuckDuckGo search via Crawl API and ingest the top results. */
  async ingestSearch(query: string, maxResults: number): Promise<{ ingested: Array<{ url: string; title: string; chunks: number }>; skipped: number }> {
    let results: WebSearchResult[];
    try {
      results = await this.crawl.search(query, maxResults);
    } catch (error) {
      this.log.warn("rag: search failed", { queryLength: query.length, error: error instanceof Error ? error.message : String(error) });
      return { ingested: [], skipped: 0 };
    }

    const ingested: Array<{ url: string; title: string; chunks: number }> = [];
    let skipped = 0;
    for (const result of results) {
      const outcome = await this.ingestUrl(result.url);
      if (outcome) ingested.push(outcome);
      else skipped += 1;
    }
    return { ingested, skipped };
  }

  /** Search the FTS5 index for chunks matching the query. */
  search(query: string, limit?: number): RagSearchResult[] {
    return this.repo.searchChunks(query, limit ?? this.options.maxChunks);
  }

  /**
   * Build a bounded context string from the top matching chunks, plus a source
   * list. Returns null when nothing matches.
   */
  async prepareContext(query: string): Promise<RagContext | null> {
    const results = this.search(query);
    if (results.length === 0) return null;

    // De-duplicate by URL, keeping the best chunk per URL.
    const byUrl = new Map<string, RagSearchResult>();
    for (const result of results) {
      const existing = byUrl.get(result.url);
      if (!existing || result.rank < existing.rank) {
        byUrl.set(result.url, result);
      }
    }

    const chunks: Array<{ url: string; title: string; content: string }> = [];
    const sources: Array<{ url: string; title: string }> = [];
    let totalChars = 0;

    for (const result of byUrl.values()) {
      const doc = this.repo.getDocument(result.url);
      const title = doc?.title ?? result.url;
      if (totalChars + result.content.length > this.options.maxContextChars) break;
      chunks.push({ url: result.url, title, content: result.content });
      sources.push({ url: result.url, title });
      totalChars += result.content.length;
      if (chunks.length >= this.options.maxChunks) break;
    }

    if (chunks.length === 0) return null;
    return { chunks, sources };
  }

  /** Number of indexed documents. */
  documentCount(): number {
    return this.repo.documentCount();
  }

  /** Number of indexed chunks. */
  chunkCount(): number {
    return this.repo.chunkCount();
  }
}
