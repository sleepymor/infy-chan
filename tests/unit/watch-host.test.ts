import { test } from "node:test";
import assert from "node:assert/strict";

import { isAllowedWatchHost } from "../../src/config.ts";
import { sanitizeProse } from "../../src/utils/format.ts";

const SUFFIXES = ["itk.ac.id", "itk.id"];

test("isAllowedWatchHost: accepts the registrable domains and their subdomains", () => {
  assert.equal(isAllowedWatchHost("itk.ac.id", SUFFIXES), true);
  assert.equal(isAllowedWatchHost("kuliah.itk.ac.id", SUFFIXES), true);
  assert.equal(isAllowedWatchHost("gerbang.itk.ac.id", SUFFIXES), true);
  assert.equal(isAllowedWatchHost("a.b.itk.ac.id", SUFFIXES), true);
});

test("isAllowedWatchHost: rejects lookalikes, IPs, ports, paths and wildcards", () => {
  const rejected = [
    "itk.ac.id.evil.com",
    "evil-itk.ac.id",
    "notitk.ac.id",
    "192.168.1.1",
    "itk.ac.id:8443",
    "itk.ac.id/admin",
    "*.itk.ac.id",
    "user@itk.ac.id",
    "",
    ".itk.ac.id",
    "itk.ac.id.",
    "itk..ac.id",
  ];
  for (const host of rejected) {
    assert.equal(isAllowedWatchHost(host, SUFFIXES), false, `expected ${JSON.stringify(host)} to be rejected`);
  }
  // Surrounding whitespace is normalised away, not treated as different host.
  assert.equal(isAllowedWatchHost("  kuliah.itk.ac.id  ", SUFFIXES), true);
});

test("sanitizeProse: neutralises pings but preserves the surrounding text", () => {
  const out = sanitizeProse("Hello @everyone <@123> and <@&456>, see <#789>");
  assert.ok(out.includes("@\u200beveryone"), out);
  assert.ok(out.includes("<\u200b@123>"), out);
  assert.ok(out.includes("<\u200b@&456>"), out);
  assert.ok(out.includes("<\u200b#789>"), out);
  // The bug in sanitizeMentionText dropped everything after "<@"; prose must not.
  assert.ok(out.includes("Hello"), out);
  assert.ok(out.includes("and"), out);
});

test("sanitizeProse: strips control characters, collapses blank lines, clamps length", () => {
  const out = sanitizeProse("a\u0000b\n\n\n\nc", 100);
  assert.equal(out, "ab\n\nc");
  assert.equal(sanitizeProse("x".repeat(50), 10).length, 10); // clamp keeps the budget, adds an ellipsis
});

test("sanitizeProse: an empty or whitespace-only answer collapses to empty", () => {
  assert.equal(sanitizeProse("   \n\t "), "");
});
