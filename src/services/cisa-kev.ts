/**
 * CISA Known Exploited Vulnerabilities catalog client.
 *
 * Shape verified against a live catalog saved to data/fixtures/cisa/kev-full.json
 * (fetched 2026-10-26): catalogVersion=2026.10.23, count=1756.
 * Top level: {title, catalogVersion, dateReleased, count, vulnerabilities:[...]}.
 * Entry fields: cveID, vendorProject, product, vulnerabilityName, dateAdded,
 * shortDescription, requiredAction, dueDate, knownRansomwareCampaignUse,
 * forensicTriage, notes, cwes[].
 *
 * KEV is the strongest relevance signal we have: it means active exploitation,
 * not merely a theoretical flaw. It is a single static JSON file, cached hard.
 */

import { z } from "zod";

import type { HttpClient } from "../utils/http.ts";

const KevEntrySchema = z.object({
  cveID: z.string(),
  vendorProject: z.string().default(""),
  product: z.string().default(""),
  vulnerabilityName: z.string().default(""),
  dateAdded: z.string().default(""),
  shortDescription: z.string().default(""),
  requiredAction: z.string().default(""),
  dueDate: z.string().nullable().optional(),
  knownRansomwareCampaignUse: z.string().default("Unknown"),
  forensicTriage: z.string().nullable().optional(),
  notes: z.string().default(""),
  cwes: z.array(z.string()).default([]),
});

const KevCatalogSchema = z.object({
  title: z.string().default("CISA Known Exploited Vulnerabilities Catalog"),
  catalogVersion: z.string().default(""),
  dateReleased: z.string().default(""),
  count: z.number().default(0),
  vulnerabilities: z.array(KevEntrySchema).default([]),
});

export interface KevRecord {
  cveId: string;
  vendorProject: string;
  product: string;
  name: string;
  shortDescription: string;
  requiredAction: string;
  dueDate: number | null;
  dateAddedMs: number | null;
  ransomwareUse: string;
  cwes: string[];
  referenceUrl: string | null;
}

export interface KevFetchResult {
  catalogVersion: string;
  dateReleased: string;
  totalEntries: number;
  items: KevRecord[];
  fetchedMs: number;
}

export const DEFAULT_KEV_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";

export class KevClient {
  private readonly http: HttpClient;
  private readonly url: string;

  constructor(options: { http: HttpClient; url?: string | undefined }) {
    this.http = options.http;
    this.url = options.url ?? DEFAULT_KEV_URL;
  }

  async fetch(): Promise<KevFetchResult> {
    const json = await this.http.getJson<unknown>(this.url);
    const parsed = KevCatalogSchema.safeParse(json);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new Error(`unexpected CISA KEV shape at ${first?.path.join(".") ?? "?"}: ${first?.message ?? "invalid"}`);
    }
    const data = parsed.data;
    return {
      catalogVersion: data.catalogVersion,
      dateReleased: data.dateReleased,
      totalEntries: data.count || data.vulnerabilities.length,
      items: data.vulnerabilities.map(toRecord),
      fetchedMs: Date.now(),
    };
  }
}

function toRecord(entry: z.infer<typeof KevEntrySchema>): KevRecord {
  return {
    cveId: entry.cveID,
    vendorProject: entry.vendorProject,
    product: entry.product,
    name: entry.vulnerabilityName,
    shortDescription: entry.shortDescription,
    requiredAction: entry.requiredAction,
    dueDate: parseDateOnly(entry.dueDate),
    dateAddedMs: parseDateOnly(entry.dateAdded),
    ransomwareUse: entry.knownRansomwareCampaignUse,
    cwes: entry.cwes,
    referenceUrl: firstUrl(entry.notes),
  };
}

/** KEV dates are "YYYY-MM-DD" — pure calendar dates, interpreted as UTC midnight. */
export function parseDateOnly(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (!match) {
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : ms;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return Date.UTC(year, month - 1, day);
}

function firstUrl(notes: string): string | null {
  for (const part of notes.split(";")) {
    const trimmed = part.trim();
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
  }
  return null;
}

/** Entries added within the last `days` days — the digest's raw material. */
export function recentKev(items: readonly KevRecord[], nowMs: number, days: number): KevRecord[] {
  const cutoff = nowMs - days * 86_400_000;
  return items.filter((item) => item.dateAddedMs !== null && item.dateAddedMs >= cutoff);
}

/** KEV entries whose due date has passed with no mitigation recorded — highest urgency. */
export function overdueKev(items: readonly KevRecord[], nowMs: number): KevRecord[] {
  return items.filter((item) => item.dueDate !== null && item.dueDate < nowMs);
}
