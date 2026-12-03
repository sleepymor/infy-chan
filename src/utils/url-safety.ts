/**
 * Public-URL guard for the opt-in web research feature.
 *
 * The crawler is allowed to reach the public internet, never this machine or
 * the local network. Checks are intentionally conservative: an unexpected
 * rejection is a failed search, while a missed private address would turn a
 * chat mention into an SSRF primitive.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type UrlSafetyResult =
  | { ok: true; url: URL }
  | { ok: false; reason: string };

export type DnsLookup = (hostname: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const MAX_URL_CHARS = 2_048;
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "metadata.google.internal",
  "host.docker.internal",
]);

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function parseIpv6Bytes(address: string): number[] | null {
  let value = address.toLowerCase().replace(/^\[|\]$/g, "");
  const dotted = value.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted?.[1]) {
    const octets = dotted[1].split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return null;
    }
    const [a, b, c, d] = octets as [number, number, number, number];
    value = `${value.slice(0, value.length - dotted[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = value.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (head.length + tail.length);
  if (missing < 0) return null;
  const groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const group of groups) {
    const parsed = Number.parseInt(group, 16);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff) return null;
    bytes.push((parsed >> 8) & 0xff, parsed & 0xff);
  }
  return bytes;
}

function isPrivateIpv6(address: string): boolean {
  const bytes = parseIpv6Bytes(address);
  if (!bytes) return true;
  if (bytes.every((byte) => byte === 0)) return true; // ::
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true; // ::1
  if ((bytes[0]! & 0xfe) === 0xfc) return true; // unique local fc00::/7
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true; // link-local fe80::/10
  // IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::/96).
  if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isPrivateIpv4(bytes.slice(12).join("."));
  }
  if (bytes.slice(0, 12).every((byte) => byte === 0)) {
    return isPrivateIpv4(bytes.slice(12).join("."));
  }
  return false;
}

/** True when an IP literal is loopback, private, link-local, or otherwise non-public. */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return isPrivateIpv4(address);
  if (kind === 6) return isPrivateIpv6(address);
  return true;
}

function hostnameIsBlocked(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host.length === 0 || host.length > 253) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  return false;
}

/**
 * Validate a URL and, for DNS names, every resolved address.
 *
 * `lookup` is injectable so unit tests never touch the network.
 */
export async function checkPublicHttpUrl(
  raw: string,
  lookup: DnsLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
): Promise<UrlSafetyResult> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty URL" };
  if (trimmed.length > MAX_URL_CHARS) return { ok: false, reason: "URL is too long" };

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "malformed URL" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `unsupported scheme ${url.protocol}` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "credentials in URL are not allowed" };
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (hostnameIsBlocked(host)) return { ok: false, reason: "local or internal hostname" };

  if (isIP(host) !== 0) {
    if (isPrivateAddress(host)) return { ok: false, reason: "private IP address" };
    return { ok: true, url };
  }

  let addresses: ReadonlyArray<{ address: string; family: number }>;
  try {
    addresses = await lookup(host);
  } catch {
    return { ok: false, reason: "DNS lookup failed" };
  }
  if (addresses.length === 0) return { ok: false, reason: "DNS returned no addresses" };
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      return { ok: false, reason: "hostname resolves to a private address" };
    }
  }
  return { ok: true, url };
}
