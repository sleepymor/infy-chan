import assert from "node:assert/strict";
import test from "node:test";

import { NvdClient } from "../../src/services/nvd.ts";
import { HttpClient } from "../../src/utils/http.ts";

const ONE_CVE = {
  resultsPerPage: 1,
  startIndex: 0,
  totalResults: 1,
  vulnerabilities: [
    {
      cve: {
        id: "CVE-2024-0001",
        descriptions: [{ lang: "en", value: "A test vulnerability." }],
        metrics: {},
        references: [],
      },
    },
  ],
};

test("NvdClient: sends the API key in the apiKey header, never the query string", async () => {
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  const http = new HttpClient({
    userAgent: "test",
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify(ONE_CVE), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });

  const nvd = new NvdClient({ http, apiKey: "fake-key-123456" });
  const record = await nvd.byId("CVE-2024-0001");

  assert.equal(record?.cveId, "CVE-2024-0001");
  assert.equal(seenUrl.includes("apiKey"), false, seenUrl);
  assert.equal(seenHeaders.apiKey, "fake-key-123456");
});
