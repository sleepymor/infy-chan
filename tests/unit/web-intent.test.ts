import { test } from "node:test";
import assert from "node:assert/strict";

import { detectWebIntent, parseSearchMarker } from "../../src/services/web-intent.ts";

test("web intent: detects a high-confidence current-info question", () => {
  const intent = detectWebIntent("what's the latest update on Rust");
  assert.equal(intent?.kind, "search");
  if (intent?.kind !== "search") return;
  assert.equal(intent.reason, "recency");
  assert.match(intent.query, /Rust programming language/i);
  assert.match(intent.query, /release notes/i);
  assert.ok(intent.query.includes(String(new Date().getFullYear())), intent.query);
});

test("web intent: does not turn an explicit Rust game question into the language", () => {
  const intent = detectWebIntent("search: latest Rust game update");
  assert.equal(intent?.kind, "search");
  if (intent?.kind !== "search") return;
  assert.match(intent.query, /Rust game/i);
  assert.ok(!intent.query.includes("programming language"), intent.query);
});

test("web intent: does not duplicate an explicit programming-language qualifier", () => {
  const intent = detectWebIntent("search: latest Rust programming language update");
  assert.equal(intent?.kind, "search");
  if (intent?.kind !== "search") return;
  assert.equal((intent.query.match(/programming language/gi) ?? []).length, 1, intent.query);
});

test("web intent: detects explicit commands, including no-space colon forms", () => {
  for (const question of ["search: Rust release notes", "search:rust release notes", "cari rust release notes", "?web rust release notes"]) {
    const intent = detectWebIntent(question);
    assert.equal(intent?.kind, "search", question);
    if (intent?.kind !== "search") continue;
    assert.equal(intent.reason, "explicit", question);
    assert.match(intent.query, /rust/i, question);
  }
});

test("web intent: extracts a URL before asking the model", () => {
  const intent = detectWebIntent("can you read https://example.com/docs?x=1, thanks");
  assert.deepEqual(intent, { kind: "url", url: "https://example.com/docs?x=1" });
});

test("web intent: leaves ordinary questions alone", () => {
  for (const question of [
    "what is a closure?",
    "jelaskan closure di JavaScript",
    "status kuliah",
    "halo Infy-chan",
    "how do I release a lock?",
  ]) {
    assert.equal(detectWebIntent(question), null, question);
  }
});

test("web intent: auto=false keeps only explicit commands and URLs", () => {
  assert.equal(detectWebIntent("latest Rust update", undefined, { auto: false }), null);
  assert.equal(detectWebIntent("search: latest Rust update", undefined, { auto: false })?.kind, "search");
  assert.equal(detectWebIntent("https://example.com/", undefined, { auto: false })?.kind, "url");
});

test("web intent: short follow-ups inherit the previous topic", () => {
  const intent = detectWebIntent("latest?", "Rust release notes");
  assert.equal(intent?.kind, "search");
  if (intent?.kind !== "search") return;
  assert.match(intent.query, /Rust programming language/i, intent.query);
  assert.match(intent.query, /release notes/i, intent.query);
});

test("web intent: parses only a standalone SEARCH marker", () => {
  assert.equal(parseSearchMarker("SEARCH: rust 1.99 release notes"), "rust 1.99 release notes");
  assert.equal(parseSearchMarker("search:   node 24 lts\nmore text"), "node 24 lts");
  assert.equal(parseSearchMarker("SEARCH:"), null);
  assert.equal(parseSearchMarker("The answer is 42."), null);
  assert.equal(parseSearchMarker("I could SEARCH: but I won't"), null);
});
