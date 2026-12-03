/**
 * GitHub trending parser.
 *
 * There is no official trending API, so this reads the HTML. Everything here is
 * isolated behind one function so a markup change breaks one parser and one test,
 * not the feature.
 *
 * Structure verified against live HTML saved to data/fixtures/github/
 * trending-weekly.html (fetched 2026-10-26, 15 `Box-row` articles):
 *
 *   <article class="Box-row">
 *     <h2 class="h3 lh-condensed">
 *       <a href="/owner/repo" class="Link"> … <span class="text-normal">owner /</span> repo</a>
 *     </h2>
 *     <p class="col-9 color-fg-muted …">description</p>
 *     <span itemprop="programmingLanguage">JavaScript</span>
 *     <a href="/owner/repo/stargazers"> … 47,945</a>
 *     <a href="/owner/repo/forks"> … 2,983</a>
 *     <span class="d-inline-block float-sm-right"> … 1,234 stars this week</span>
 *   </article>
 *
 * Deliberate choices:
 *  - Repository identity comes from the h2 anchor href, never from displayed text
 *    (the owner span contains "owner /" with whitespace, and the repo name is a
 *    loose text node).
 *  - Counts are parsed from digit groups only, so "47,945" and "1 234" both work.
 *  - A row with no resolvable owner/repo is dropped, not guessed at.
 *  - If zero rows parse we throw: an empty-but-successful fetch means the markup
 *    changed or we were served a block page, and silently reporting "no trending
 *    repos" would be a lie.
 */

import * as cheerio from "cheerio";

export interface TrendingRepo {
  owner: string;
  name: string;
  fullName: string;
  url: string;
  description: string;
  language: string | null;
  stars: number | null;
  forks: number | null;
  starsThisPeriod: number | null;
  /** Contributor logins shown in the "Built by" block, when present. */
  builtBy: string[];
  /** True when the repository is marked archived on GitHub (trending never shows these). */
  archived?: boolean | undefined;
}

export interface TrendingParseResult {
  repos: TrendingRepo[];
  /** Total `article.Box-row` elements seen, before validation. Diagnostics only. */
  rowCount: number;
  /** Rows dropped for lacking a resolvable owner/repo. */
  skipped: number;
  period: string;
  language: string | null;
}

export class TrendingParseError extends Error {
  readonly rowCount: number;

  constructor(message: string, rowCount: number) {
    super(message);
    this.name = "TrendingParseError";
    this.rowCount = rowCount;
  }
}

const OWNER_REPO = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

/** Parse digits out of a locale-formatted count. Returns null when nothing numeric. */
export function parseCount(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, "");
  if (digits.length === 0) return null;
  const value = Number(digits);
  return Number.isFinite(value) ? value : null;
}

function normalizeOwner(input: string): string {
  return input.trim().replace(/^@/, "");
}

function isAllowedName(value: string): boolean {
  if (value.length === 0 || value.length > 100) return false;
  if (value === ".git" || value.endsWith(".git")) return false;
  return /^[A-Za-z0-9_.-]+$/.test(value);
}

export function parseTrendingHtml(html: string, options: { period?: string; language?: string | null } = {}): TrendingParseResult {
  const $ = cheerio.load(html);
  const repos: TrendingRepo[] = [];
  let rowCount = 0;
  let skipped = 0;

  $("article.Box-row").each((_index, element) => {
    rowCount += 1;
    const row = $(element);

    const heading = row.find("h2 a[href]").first();
    const href = heading.attr("href") ?? "";
    const path = href.split("?").shift() ?? "";
    const match = OWNER_REPO.exec(path.replace(/\/+$/, ""));
    if (!match) {
      skipped += 1;
      return;
    }
    const owner = normalizeOwner(match[1] ?? "");
    const name = (match[2] ?? "").replace(/\.git$/, "");
    if (!isAllowedName(owner) || !isAllowedName(name)) {
      skipped += 1;
      return;
    }

    const description = (row.find("p").first().text() || "").replace(/\s+/g, " ").trim();

    const languageRaw = row.find('[itemprop="programmingLanguage"]').first().text();
    const language = languageRaw.trim().length > 0 ? languageRaw.trim() : null;

    const starsHref = `/owner/repo/stargazers`.replace("owner/repo", `${owner}/${name}`);
    const forksHref = starsHref.replace("/stargazers", "/forks");
    const stars = parseCount(row.find(`a[href="${starsHref}"]`).first().text());
    const forks = parseCount(row.find(`a[href="${forksHref}"]`).first().text());

    const periodSpan = row.find("span.float-sm-right").first();
    const starsThisPeriod = periodSpan.length > 0 ? parseCount(periodSpan.text()) : null;

    const builtBy: string[] = [];
    periodSpan.prevAll("span").add(row.find("span").not(".float-sm-right")).each((_i, el) => {
      const span = $(el);
      if (!/built by/i.test(span.text())) return;
      span.find("a img[alt]").each((_j, img) => {
        const alt = $(img).attr("alt");
        if (alt) builtBy.push(normalizeOwner(alt));
      });
    });

    repos.push({
      owner,
      name,
      fullName: `${owner}/${name}`,
      url: `https://github.com/${owner}/${name}`,
      description,
      language,
      stars,
      forks,
      starsThisPeriod,
      builtBy: [...new Set(builtBy)].slice(0, 10),
    });
  });

  if (repos.length === 0) {
    throw new TrendingParseError(
      `no trending repositories parsed (found ${rowCount} Box-row element(s)); ` +
        "GitHub changed the page markup or served a challenge page",
      rowCount,
    );
  }

  return {
    repos,
    rowCount,
    skipped,
    period: options.period ?? "weekly",
    language: options.language ?? null,
  };
}

export const TRENDING_URL = "https://github.com/trending";

export function trendingUrl(period = "weekly", language?: string | null): string {
  const base = language ? `${TRENDING_URL}/${encodeURIComponent(language)}` : TRENDING_URL;
  return `${base}?since=${encodeURIComponent(period)}`;
}

export class GithubTrendingClient {
  private readonly http: import("../utils/http.ts").HttpClient;

  constructor(options: { http: import("../utils/http.ts").HttpClient }) {
    this.http = options.http;
  }

  async fetch(period = "weekly", language?: string | null): Promise<TrendingParseResult> {
    const url = trendingUrl(period, language);
    const response = await this.http.get(url, {
      accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
    });
    return parseTrendingHtml(response.text, { period, language: language ?? null });
  }
}
