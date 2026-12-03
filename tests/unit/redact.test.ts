import assert from "node:assert/strict";
import test from "node:test";

import { collectSecretCandidates, scrubText } from "../../src/utils/redact.ts";

test("collectSecretCandidates: keeps a literal API key so it can be scrubbed from URLs", () => {
  const key = "FAKE1234-0000-1111-2222-333344445555";
  const secrets = collectSecretCandidates([key]);
  assert.ok(secrets.includes(key));
  const scrubbed = scrubText(`GET https://example.test?apiKey=${key}`, secrets);
  assert.equal(scrubbed.includes(key), false, scrubbed);
  assert.match(scrubbed, /<redacted:len=\d+>/);
});

test("collectSecretCandidates: ignores values too short to scrub safely", () => {
  assert.deepEqual(collectSecretCandidates(["", "abc", undefined]), []);
});
