import { test } from "node:test";
import assert from "node:assert/strict";
import { RelevanceScorer } from "../../src/services/relevance.ts";
import type { CveRecord } from "../../src/services/nvd.ts";
import type { KevRecord } from "../../src/services/cisa-kev.ts";

test("RelevanceScorer: gives massive score boost to KEV entries", () => {
  const scorer = new RelevanceScorer({
    keywords: ["nginx", "linux", "openssh"],
    minCvss: 7,
    nowMs: Date.now(),
  });

  const cve: CveRecord = {
    cveId: "CVE-2026-9999",
    publishedMs: Date.now() - 3600_000,
    modifiedMs: Date.now(),
    sourceIdentifier: "nvd",
    vulnStatus: "Analyzed",
    description: "An issue in some obscure library.",
    cvssScore: 6.5, // below minCvss normally
    cvssSeverity: "MEDIUM",
    cvssVector: null,
    cvssSource: null,
    vendors: [],
    products: [],
    references: [],
  };

  // Without KEV, it drops below threshold
  const unkev = scorer.score(cve, null);
  assert.equal(unkev, null);

  // With KEV, it gets included with +50 boost + cvss baseline
  const kev: KevRecord = {
    cveId: "CVE-2026-9999",
    vendorProject: "Test",
    product: "TestProduct",
    name: "Test Vuln",
    shortDescription: "Exploited in wild",
    requiredAction: "Apply update",
    dueDate: null,
    dateAddedMs: Date.now(),
    ransomwareUse: "Known",
    cwes: [],
    referenceUrl: null,
  };

  const withKev = scorer.score(cve, kev);
  assert.ok(withKev);
  assert.ok(withKev.score >= 70);
  assert.equal(withKev.kev, true);
});
