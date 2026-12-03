import { test } from "node:test";
import assert from "node:assert/strict";

import { checkPublicHttpUrl, isPrivateAddress } from "../../src/utils/url-safety.ts";

test("url safety: rejects loopback, private, link-local and metadata literals", async () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "198.18.0.1",
    "224.0.0.1",
    "0.0.0.0",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test("url safety: validates schemes, credentials and local hostnames", async () => {
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];

  assert.equal((await checkPublicHttpUrl("https://example.com/a", lookup)).ok, true);
  assert.equal((await checkPublicHttpUrl("http://example.com:8443/a", lookup)).ok, true);

  for (const raw of [
    "",
    "not a URL",
    "ftp://example.com/file",
    "data:text/plain,hello",
    "https://user:pass@example.com/",
    "http://localhost/",
    "http://foo.local/",
    "http://foo.internal/",
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    `https://example.com/${"a".repeat(2_100)}`,
  ]) {
    const result = await checkPublicHttpUrl(raw, lookup);
    assert.equal(result.ok, false, raw);
  }
});

test("url safety: rejects a public hostname that resolves to a private address", async () => {
  const privateLookup = async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "10.0.0.7", family: 4 },
  ];
  const noAddresses = async () => [];
  const failedLookup = async () => {
    throw new Error("NXDOMAIN");
  };

  assert.equal((await checkPublicHttpUrl("https://example.com/", privateLookup)).ok, false);
  assert.equal((await checkPublicHttpUrl("https://example.com/", noAddresses)).ok, false);
  assert.equal((await checkPublicHttpUrl("https://example.com/", failedLookup)).ok, false);
});
