import { test } from "node:test";
import assert from "node:assert/strict";

import { prepareTtsText } from "../../src/services/tts-text.ts";

test("prepareTtsText: removes Discord noise, markdown, URLs, and source footers", () => {
  const raw =
    "Halo <@123>! **Rust 1.99.1** rilis [1].\n\n" +
    "Baca https://doc.rust-lang.org/stable/releases.html ya.\n" +
    "```rust\nfn main() {}\n```\n" +
    "Sources: https://example.com/one\nhttps://example.com/two";
  const text = prepareTtsText(raw);
  assert.ok(text.startsWith("Halo"), text);
  assert.ok(text.includes("Rust 1.99.1"), text);
  assert.ok(text.includes("rilis"), text);
  assert.ok(!text.includes("http"), text);
  assert.ok(!text.includes("<@"), text);
  assert.ok(!text.includes("Sources:"), text);
  assert.ok(!text.includes("fn main"), text);
  assert.ok(text.includes("kode"), text);
});

test("prepareTtsText: keeps C# and strips only markdown headings", () => {
  const text = prepareTtsText("## Bahasa C#\nC# dipakai untuk game.");
  assert.equal(text, "Bahasa C# C# dipakai untuk game.");
});

test("prepareTtsText: caps long prose at a sentence boundary", () => {
  const raw =
    "Ini kalimat pertama yang cukup panjang untuk melewati ambang batas. " + "kata ".repeat(200);
  const text = prepareTtsText(raw, 80);
  assert.ok(text.length <= 80, text);
  assert.equal(text, "Ini kalimat pertama yang cukup panjang untuk melewati ambang batas.");
});

test("prepareTtsText: returns empty when nothing speakable remains", () => {
  assert.equal(prepareTtsText("https://example.com"), "");
  assert.equal(prepareTtsText("** *** ` `"), "");
});
