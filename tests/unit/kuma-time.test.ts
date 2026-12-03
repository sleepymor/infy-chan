import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { parseKumaUtc } from "../../src/services/kuma-local.ts";
import { parseBeatTime } from "../../src/services/monitor-tracker.ts";

test("parseKumaUtc and parseBeatTime: correctly enforce UTC across bare datetimes", () => {
  const bare = "2026-10-26 16:25:07.452";
  const epochFromKuma = parseKumaUtc(bare);
  const epochFromTracker = parseBeatTime(bare);

  assert.ok(epochFromKuma !== null);
  assert.ok(epochFromTracker !== null);
  assert.equal(epochFromKuma, epochFromTracker);

  // Must match Date.UTC
  const expectedUtc = Date.UTC(2026, 9, 26, 16, 25, 7, 452);
  assert.equal(epochFromKuma, expectedUtc);
});
