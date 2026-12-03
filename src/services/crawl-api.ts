/**
 * Thin client for the local Crawl API service.
 *
 * Crawl API owns the browser and DuckDuckGo parsing. Infy-chan only sends a
 * query or a URL and consumes normalised JSON; no HTML ever enters the bot.
 */

import type { HttpClient } from "../utils/http.ts";
import type { Logger } from "../utils/logger.ts";

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface CrawlPage {
  url: string;
  title: string;
  text: string;
}

interface SearchResponse {
  results?: Array<{ title?: unknown; url?: unknown; snippet?: unknown }>;
}

interface ScrapeResponse {
  result?: {
    url?: unknown;
    title?: unknown;
    content?: unknown;
    text?: unknown;
    markdown?: unknown;
  };
}

export interface CrawlApiOptions {
  http: HttpClient;
  baseUrl: string;
  timeoutMs: number;
  logger: Logger;
}

export class CrawlApiClient {
  private readonly http: HttpClient;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly log: Logger;

  constructor(options: CrawlApiOptions) {
    this.http = options.http;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs;
    this.log = options.logger.child({ component: "crawl-api" });
  }

  async search(query: string, maxResults: number): Promise<WebSearchResult[]> {
    const response = await this.http.postJson<SearchResponse>(
      `${this.baseUrl}/search`,
      { query: query.slice(0, 300), maxResults },
      { timeoutMs: this.timeoutMs, maxBytes: 256_000 },
    );
    if (!Array.isArray(response.results)) return [];
    const out: WebSearchResult[] = [];
    for (const item of response.results) {
      if (typeof item?.title !== "string" || typeof item.url !== "string") continue;
      out.push({
        title: item.title.trim().slice(0, 200),
        url: item.url.trim(),
        snippet: typeof item.snippet === "string" ? item.snippet.trim().slice(0, 500) : "",
      });
      if (out.length >= maxResults) break;
    }
    this.log.debug("search returned", { results: out.length });
    return out;
  }

  async scrape(url: string): Promise<CrawlPage | null> {
    const response = await this.http.postJson<ScrapeResponse>(
      `${this.baseUrl}/scrape`,
      { url, format: "text", store: false, blockPrivate: true },
      { timeoutMs: this.timeoutMs, maxBytes: 1_000_000 },
    );
    const result = response.result;
    if (!result) return null;
    const text =
      typeof result.text === "string"
        ? result.text
        : typeof result.markdown === "string"
          ? result.markdown
          : typeof result.content === "string"
            ? result.content
            : "";
    if (text.trim().length === 0) return null;
    return {
      url: typeof result.url === "string" ? result.url : url,
      title: typeof result.title === "string" ? result.title.trim().slice(0, 200) : "",
      text,
    };
  }
}
