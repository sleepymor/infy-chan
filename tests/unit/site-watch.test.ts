import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Database } from "../../src/database/index.ts";
import { KvRepo } from "../../src/database/repos.ts";
import { SiteWatchRepo } from "../../src/database/site-watch-repo.ts";
import { SiteWatchFeature } from "../../src/services/site-watch.ts";
import type { ChannelSender, OutgoingPayload, SendOutcome } from "../../src/discord/publisher.ts";
import { HttpClient } from "../../src/utils/http.ts";
import { Logger } from "../../src/utils/logger.ts";
import { FixedClock } from "../../src/utils/time.ts";

const logger = new Logger({ level: "error" });

class FakeSender implements ChannelSender {
  readonly sends: Array<{ channelId: string; payload: OutgoingPayload }> = [];
  readonly edits: Array<{ channelId: string; messageId: string; payload: OutgoingPayload }> = [];
  private nextId = 1;

  async send(channelId: string, payload: OutgoingPayload): Promise<SendOutcome> {
    this.sends.push({ channelId, payload });
    return { ok: true, messageId: `m${this.nextId++}`, skipped: null, error: null };
  }

  async edit(channelId: string, messageId: string, payload: OutgoingPayload): Promise<SendOutcome> {
    this.edits.push({ channelId, messageId, payload });
    return { ok: true, messageId, skipped: null, error: null };
  }
}

function makeFeature(
  options: { announceEveryone?: boolean; announceRecovery?: boolean; probeStatus?: number } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "infy-chan-watch-"));
  const db = new Database({ path: join(dir, "test.db"), requireLock: false });
  const repo = new SiteWatchRepo(db);
  const kv = new KvRepo(db);
  const clock = new FixedClock(1_700_000_000_000);
  const sender = new FakeSender();
  let up = true;
  const fixedStatus = options.probeStatus;
  const http = new HttpClient({
    userAgent: "infy-chan-test",
    fetchImpl: (async () =>
      new Response(fixedStatus !== undefined ? "" : "<html>ok</html>", {
        status: fixedStatus ?? (up ? 200 : 503),
      })) as unknown as typeof fetch,
  });

  const feature = new SiteWatchFeature({
    http,
    repo,
    kv,
    logger,
    sender,
    resolveChannel: () => "chan-itk",
    hosts: ["kuliah.itk.ac.id"],
    allowSuffixes: ["itk.ac.id", "itk.id"],
    intervalMs: 300_000,
    timeoutMs: 2_000,
    slowMs: 3_000,
    confirmCount: 2,
    confirmWindowMs: 20_000,
    boardEnabled: true,
    announceRecovery: options.announceRecovery ?? true,
    announceEveryone: options.announceEveryone ?? false,
    outageRoleId: "role-1",
    suppressKumaDups: false,
    nowMs: () => clock.now(),
  });

  return {
    feature,
    repo,
    kv,
    http,
    sender,
    clock,
    setUp: (value: boolean) => {
      up = value;
    },
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("SiteWatchFeature: baselines silently, then confirms down and recovery with anti-flap", async () => {
  const ctx = makeFeature({ announceEveryone: false });
  try {
    // First contact: adopt `up` without announcing; only the board is posted.
    await ctx.feature.pollOnce("startup");
    assert.equal(ctx.sender.sends.length, 1, "only the status board is posted on first contact");
    assert.equal(ctx.sender.edits.length, 0);
    assert.equal(ctx.repo.get("kuliah.itk.ac.id")?.confirmedStatus, "up");

    // One failed probe is not enough to declare an outage.
    ctx.setUp(false);
    ctx.clock.advance(1_000);
    await ctx.feature.pollOnce("interval");
    assert.equal(ctx.repo.get("kuliah.itk.ac.id")?.pendingStatus, "down");
    assert.equal(ctx.repo.get("kuliah.itk.ac.id")?.confirmedStatus, "up");
    assert.equal(ctx.sender.sends.length, 1, "no alert while the transition is unconfirmed");

    // Second consecutive failure confirms it.
    ctx.clock.advance(1_000);
    await ctx.feature.pollOnce("accelerated");
    const state = ctx.repo.get("kuliah.itk.ac.id");
    assert.equal(state?.confirmedStatus, "down");
    assert.equal(state?.pendingStatus, null);
    const downAlert = ctx.sender.sends[1];
    assert.ok(downAlert);
    assert.match(String(downAlert.payload.embeds?.[0]?.title), /DOWN/);
    assert.equal(downAlert.payload.mentionEveryone ?? false, false);
    assert.equal(downAlert.payload.mentionRoleId, null, "outages still use the normal alert path ping policy");

    // Recovery: two good probes, then a recovery post that pings the role.
    ctx.setUp(true);
    ctx.clock.advance(1_000);
    await ctx.feature.pollOnce("interval");
    ctx.clock.advance(1_000);
    await ctx.feature.pollOnce("accelerated");
    const recovery = ctx.sender.sends[2];
    assert.ok(recovery);
    assert.match(String(recovery.payload.embeds?.[0]?.title), /RECOVERED/);
    assert.equal(recovery.payload.mentionRoleId, "role-1");
    assert.equal(recovery.payload.mentionEveryone ?? false, false);

    const history = ctx.feature.history("kuliah.itk.ac.id", 10);
    assert.deepEqual(
      history.map((e) => `${e.fromStatus}->${e.toStatus}`),
      ["down->up", "up->down"], // newest first
    );
  } finally {
    ctx.cleanup();
  }
});

test("SiteWatchFeature: @everyone is opt-in and only ever set by the recovery path", async () => {
  const ctx = makeFeature({ announceEveryone: true });
  try {
    await ctx.feature.pollOnce("startup");
    ctx.setUp(false);
    ctx.clock.advance(1_000);
    await ctx.feature.pollOnce("interval");
    ctx.clock.advance(1_000);
    await ctx.feature.pollOnce("interval");

    const downAlert = ctx.sender.sends[1];
    assert.ok(downAlert);
    assert.equal(downAlert.payload.mentionEveryone ?? false, false, "an outage never pings @everyone");

    ctx.setUp(true);
    ctx.clock.advance(1_000);
    await ctx.feature.pollOnce("interval");
    ctx.clock.advance(1_000);
    await ctx.feature.pollOnce("interval");
    const recovery = ctx.sender.sends[2];
    assert.ok(recovery);
    assert.equal(recovery.payload.mentionEveryone, true);
    assert.equal(recovery.payload.mentionRoleId, null);
  } finally {
    ctx.cleanup();
  }
});

test("SiteWatchFeature: addHost enforces the suffix allowlist", () => {
  const ctx = makeFeature();
  try {
    const rejected = ctx.feature.addHost("itk.ac.id.evil.com", "admin");
    assert.equal(rejected.ok, false);
    const accepted = ctx.feature.addHost("lms.itk.ac.id", "admin");
    assert.equal(accepted.ok, true);
    assert.ok(ctx.repo.get("lms.itk.ac.id"));
    assert.equal(ctx.feature.removeHost("lms.itk.ac.id", "admin").ok, true);
    assert.equal(ctx.repo.get("lms.itk.ac.id"), undefined);
  } finally {
    ctx.cleanup();
  }
});

test("SiteWatchFeature: removing a seed host stays removed across syncHosts", async () => {
  const ctx = makeFeature();
  try {
    assert.equal(ctx.feature.removeHost("kuliah.itk.ac.id", "admin").ok, true);
    await ctx.feature.pollOnce("startup");
    assert.equal(ctx.repo.get("kuliah.itk.ac.id")?.enabled, false);
    assert.equal(ctx.feature.overview().rows.length, 0);
    // Re-adding is the explicit way back.
    assert.equal(ctx.feature.addHost("kuliah.itk.ac.id", "admin").ok, true);
    assert.equal(ctx.repo.get("kuliah.itk.ac.id")?.enabled, true);
  } finally {
    ctx.cleanup();
  }
});

test("SiteWatchFeature: probe classification — redirect is up, 4xx is degraded, 5xx is down", async () => {
  const redirect = makeFeature({ probeStatus: 302 });
  const clientError = makeFeature({ probeStatus: 404 });
  const serverError = makeFeature({ probeStatus: 503 });
  try {
    const redirected = await redirect.feature.probe("kuliah.itk.ac.id");
    assert.equal(redirected.status, "up", "a redirect proves the host answered without being followed");
    assert.equal(redirected.statusCode, 302);

    const degraded = await clientError.feature.probe("kuliah.itk.ac.id");
    assert.equal(degraded.status, "degraded", "4xx means reachable but misconfigured");

    const down = await serverError.feature.probe("kuliah.itk.ac.id");
    assert.equal(down.status, "down");
    assert.equal(down.statusCode, 503);
  } finally {
    redirect.cleanup();
    clientError.cleanup();
    serverError.cleanup();
  }
});

test("SiteWatchFeature: a restart reuses the existing board message instead of posting a new one", async () => {
  const ctx = makeFeature();
  try {
    await ctx.feature.pollOnce("startup");
    assert.equal(ctx.sender.sends.length, 1);

    // A fresh instance with the same database and kv is what a process restart
    // looks like. The saved message id must be edited, not duplicated.
    const restarted = new SiteWatchFeature({
      http: ctx.http,
      repo: ctx.repo,
      kv: ctx.kv,
      logger,
      sender: ctx.sender,
      resolveChannel: () => "chan-itk",
      hosts: ["kuliah.itk.ac.id"],
      allowSuffixes: ["itk.ac.id", "itk.id"],
      intervalMs: 300_000,
      timeoutMs: 2_000,
      slowMs: 3_000,
      confirmCount: 2,
      confirmWindowMs: 20_000,
      boardEnabled: true,
      announceRecovery: true,
      announceEveryone: false,
      outageRoleId: "role-1",
      suppressKumaDups: false,
      nowMs: () => ctx.clock.now(),
    });
    ctx.clock.advance(5_000);
    await restarted.pollOnce("startup");
    assert.equal(ctx.sender.sends.length, 1, "no second board message");
    assert.equal(ctx.sender.edits.length, 1);
    assert.equal(ctx.sender.edits[0]?.messageId, "m1");
  } finally {
    ctx.cleanup();
  }
});
