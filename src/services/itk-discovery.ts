/**
 * Passive ITK hostname candidate discovery.
 *
 * Scans Certificate Transparency (via crt.sh) and public DNS seeds for *.itk.ac.id
 * hostnames, storing them in `discovery_candidate` for administrator review.
 *
 * STRICT BOUNDARIES — this is safety-critical:
 *  - Passive observation ONLY. No port scanning, no directory fuzzing, no active probing.
 *  - Everything lands in `discovery_candidate` with status='candidate'.
 *  - Nothing is EVER automatically promoted to monitored status.
 *  - Review-only: an admin must inspect and approve via `/status discovery`.
 */

import type { HttpClient } from "../utils/http.ts";
import type { DiscoveryRepo } from "../database/bug-repo.ts";
import type { Logger } from "../utils/logger.ts";

export interface DiscoveryOptions {
  http: HttpClient;
  repo: DiscoveryRepo;
  logger: Logger;
  domain?: string;
}

interface CrtShEntry {
  name_value?: string;
  common_name?: string;
}

export class ItkDiscoveryService {
  private readonly http: HttpClient;
  private readonly repo: DiscoveryRepo;
  private readonly log: Logger;
  private readonly targetDomain: string;

  constructor(options: DiscoveryOptions) {
    this.http = options.http;
    this.repo = options.repo;
    this.log = options.logger.child({ component: "discovery" });
    this.targetDomain = options.domain ?? "itk.ac.id";
  }

  /**
   * Query Certificate Transparency logs via crt.sh (passive OSINT).
   * Parses wildcard and multi-name certificates, normalizes hostnames,
   * and saves candidates to SQLite.
   */
  async syncCertTransparency(): Promise<{ found: number; newObserved: number }> {
    const url = `https://crt.sh/?q=%.${encodeURIComponent(this.targetDomain)}&output=json`;
    this.log.info("querying crt.sh for passive candidates", { domain: this.targetDomain });

    let entries: CrtShEntry[];
    try {
      entries = await this.http.getJson<CrtShEntry[]>(url, { timeoutMs: 30_000 });
    } catch (err) {
      this.log.warn("crt.sh passive lookup failed", { error: err instanceof Error ? err.message : String(err) });
      return { found: 0, newObserved: 0 };
    }

    if (!Array.isArray(entries)) {
      this.log.warn("crt.sh returned non-array payload");
      return { found: 0, newObserved: 0 };
    }

    const hostnames = new Set<string>();
    for (const entry of entries) {
      const raw = `${entry.name_value ?? ""}\n${entry.common_name ?? ""}`;
      for (const line of raw.split("\n")) {
        const clean = line.trim().toLowerCase().replace(/^\*\./, "");
        if (clean.endsWith(`.${this.targetDomain}`) || clean === this.targetDomain) {
          if (/^[a-z0-9.-]+$/.test(clean) && !clean.includes(" ")) {
            hostnames.add(clean);
          }
        }
      }
    }

    let count = 0;
    for (const host of hostnames) {
      this.repo.observe({
        hostname: host,
        registrableDomain: this.targetDomain,
        source: "crt.sh",
        detail: "certificate transparency log",
      });
      count++;
    }

    this.log.info("passive discovery completed", { totalCandidates: hostnames.size });
    return { found: hostnames.size, newObserved: count };
  }
}
