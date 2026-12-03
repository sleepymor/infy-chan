/**
 * Orchestrates a DuckDuckGo search through Crawl API and turns the result into
 * a compact, bounded evidence packet for the mention prompt.
 *
 * All failures are normal: the caller has a deterministic "couldn't check the
 * web" reply. The service never throws into the Discord handler.
 */

import type { CrawlApiClient, CrawlPage, WebSearchResult } from "./crawl-api.ts";
import type { Logger } from "../utils/logger.ts";
import { checkPublicHttpUrl, type DnsLookup } from "../utils/url-safety.ts";

export interface WebEvidencePage {
  url: string;
  title: string;
  text: string;
}

export interface WebEvidence {
  query: string;
  searchedAtMs: number;
  results: WebSearchResult[];
  page?: WebEvidencePage | undefined;
}

export interface WebResearchOptions {
  crawl: CrawlApiClient;
  logger: Logger;
  maxResults: number;
  fetchPages: number;
  maxPageChars: number;
  cacheTtlMs: number;
  nowMs?: (() => number) | undefined;
  lookup?: DnsLookup | undefined;
}

const MAX_SNIPPET_CHARS = 400;

function cleanPageText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export class WebResearchService {
  private readonly crawl: CrawlApiClient;
  private readonly log: Logger;
  private readonly options: WebResearchOptions;
  private readonly nowMs: () => number;
  private readonly cache = new Map<string, { expiresAtMs: number; evidence: WebEvidence }>();

  constructor(options: WebResearchOptions) {
    this.options = options;
    this.crawl = options.crawl;
    this.log = options.logger.child({ component: "web-research" });
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /** Search DuckDuckGo and fetch the first result page when configured. */
  async research(query: string): Promise<WebEvidence | null> {
    const normalized = query.trim().slice(0, 300);
    if (normalized.length === 0) return null;

    const key = normalized.toLowerCase();
    const cached = this.cache.get(key);
    const now = this.nowMs();
    if (cached && cached.expiresAtMs > now) {
      this.log.debug("web research cache hit", { queryLength: normalized.length });
      return cached.evidence;
    }

    const started = Date.now();
    let rawResults: WebSearchResult[];
    try {
      rawResults = await this.crawl.search(normalized, this.options.maxResults);
    } catch (error) {
      this.log.warn("web search failed", {
        queryLength: normalized.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }

    const results: WebSearchResult[] = [];
    const seen = new Set<string>();
    for (const item of rawResults) {
      const checked = await this.check(item.url);
      if (!checked) {
        this.log.debug("web result rejected", { urlLength: item.url.length });
        continue;
      }
      if (seen.has(checked)) continue;
      seen.add(checked);
      results.push({
        title: item.title.slice(0, 200),
        url: checked,
        snippet: item.snippet.slice(0, MAX_SNIPPET_CHARS),
      });
      if (results.length >= this.options.maxResults) break;
    }

    if (results.length === 0) {
      this.log.info("web search returned no usable results", { queryLength: normalized.length });
      return null;
    }

    let page: WebEvidencePage | undefined;
    if (this.options.fetchPages > 0) {
      for (const result of results.slice(0, this.options.fetchPages)) {
        const fetched = await this.fetchPage(result.url);
        if (fetched) {
          page = fetched;
          break;
        }
      }
    }

    const evidence: WebEvidence = {
      query: normalized,
      searchedAtMs: now,
      results,
      ...(page ? { page } : {}),
    };
    if (this.options.cacheTtlMs > 0) {
      this.cache.set(key, { expiresAtMs: now + this.options.cacheTtlMs, evidence });
      if (this.cache.size > 50) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
    }
    this.log.info("web research complete", {
      queryLength: normalized.length,
      results: results.length,
      page: Boolean(page),
      elapsedMs: Date.now() - started,
    });
    return evidence;
  }

  /** Scrape one user-supplied URL, guarded by the public-URL check. */
  async scrapeUrl(rawUrl: string): Promise<WebEvidence | null> {
    const checked = await this.check(rawUrl);
    if (!checked) return null;
    const page = await this.fetchPage(checked);
    if (!page) return null;
    return {
      query: checked,
      searchedAtMs: this.nowMs(),
      results: [{ title: page.title || checked, url: checked, snippet: "" }],
      page,
    };
  }

  private async check(rawUrl: string): Promise<string | null> {
    const checked = await checkPublicHttpUrl(rawUrl, this.options.lookup);
    if (!checked.ok) {
      this.log.warn("web URL rejected", { reason: checked.reason });
      return null;
    }
    return checked.url.toString();
  }

  private async fetchPage(url: string): Promise<WebEvidencePage | null> {
    try {
      const page: CrawlPage | null = await this.crawl.scrape(url);
      if (!page) return null;
      const text = cleanPageText(page.text).slice(0, this.options.maxPageChars);
      if (text.length === 0) return null;
      return {
        url,
        title: page.title.slice(0, 200),
        text,
      };
    } catch (error) {
      this.log.warn("web page fetch failed", {
        urlLength: url.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}
