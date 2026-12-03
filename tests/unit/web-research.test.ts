import { test } from "node:test";
import assert from "node:assert/strict";

import type { CrawlApiClient, CrawlPage, WebSearchResult } from "../../src/services/crawl-api.ts";
import { WebResearchService } from "../../src/services/web-research.ts";
import type { Logger } from "../../src/utils/logger.ts";

const logger = {
  child: () => logger,
  info: () => {},
  warn: () => {},
  debug: () => {},
  error: () => {},
} as unknown as Logger;

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function serviceWith(crawl: {
  search: (query: string, maxResults: number) => Promise<WebSearchResult[]>;
  scrape: (url: string) => Promise<CrawlPage | null>;
}, overrides: Partial<ConstructorParameters<typeof WebResearchService>[0]> = {}): WebResearchService {
  return new WebResearchService({
    crawl: crawl as unknown as CrawlApiClient,
    logger,
    maxResults: 3,
    fetchPages: 1,
    maxPageChars: 120,
    cacheTtlMs: 60_000,
    nowMs: () => 1_000,
    lookup: publicLookup,
    ...overrides,
  });
}

test("web research: filters private URLs, deduplicates, and fetches the top page", async () => {
  let searched = "";
  let scraped = "";
  const crawl = {
    search: async (query: string) => {
      searched = query;
      return [
        { title: "Private", url: "http://127.0.0.1/admin", snippet: "no" },
        { title: "Rust release notes", url: "https://doc.rust-lang.org/releases.html", snippet: "Version 1.99" },
        { title: "Duplicate", url: "https://doc.rust-lang.org/releases.html", snippet: "duplicate" },
        { title: "News", url: "https://example.com/rust", snippet: "more" },
      ];
    },
    scrape: async (url: string) => {
      scraped = url;
      return {
        url,
        title: "Rust Release Notes",
        text: "Version 1.99.1 (2026-10-15)\n\n  Library fixes. ",
      };
    },
  };
  const research = serviceWith(crawl);

  const evidence = await research.research("latest Rust release");
  assert.ok(evidence);
  assert.equal(searched, "latest Rust release");
  assert.equal(scraped, "https://doc.rust-lang.org/releases.html");
  assert.deepEqual(
    evidence.results.map((item) => item.url),
    ["https://doc.rust-lang.org/releases.html", "https://example.com/rust"],
  );
  assert.equal(evidence.page?.url, "https://doc.rust-lang.org/releases.html");
  assert.match(evidence.page?.text ?? "", /Version 1\.99\.1/);
  assert.ok(!evidence.page?.text.includes("  "), evidence.page?.text);
});

test("web research: caches identical queries until the TTL expires", async () => {
  let searches = 0;
  let now = 1_000;
  const crawl = {
    search: async () => {
      searches += 1;
      return [{ title: "Result", url: "https://example.com/", snippet: "ok" }];
    },
    scrape: async (url: string) => ({ url, title: "Example", text: "page" }),
  };
  const research = serviceWith(crawl, { cacheTtlMs: 100, nowMs: () => now });

  assert.ok(await research.research("same query"));
  assert.ok(await research.research("same query"));
  assert.equal(searches, 1);

  now = 1_200;
  assert.ok(await research.research("same query"));
  assert.equal(searches, 2);
});

test("web research: returns null honestly when search fails or has no usable results", async () => {
  const failing = serviceWith({
    search: async () => {
      throw new Error("search offline");
    },
    scrape: async () => null,
  });
  assert.equal(await failing.research("anything"), null);

  const privateOnly = serviceWith({
    search: async () => [{ title: "Private", url: "http://10.0.0.5/", snippet: "no" }],
    scrape: async () => null,
  });
  assert.equal(await privateOnly.research("anything"), null);
});

test("web research: keeps snippets when the page fetch fails", async () => {
  const research = serviceWith({
    search: async () => [{ title: "Result", url: "https://example.com/", snippet: "useful snippet" }],
    scrape: async () => {
      throw new Error("page timeout");
    },
  });

  const evidence = await research.research("query");
  assert.ok(evidence);
  assert.equal(evidence.results[0]?.snippet, "useful snippet");
  assert.equal(evidence.page, undefined);
});

test("web research: refuses to scrape a private URL", async () => {
  let scraped = false;
  const research = serviceWith({
    search: async () => [],
    scrape: async (url: string) => {
      scraped = true;
      return { url, title: "", text: "secret" };
    },
  });

  assert.equal(await research.scrapeUrl("http://169.254.169.254/latest/meta-data/"), null);
  assert.equal(scraped, false);
});
