import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig } from "../../src/config.ts";
import { StatusFeature } from "../../src/features/status.ts";
import type { Logger } from "../../src/utils/logger.ts";

function fakeLogger(): Logger {
  const logger = {
    child: () => logger,
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: () => {},
  };
  return logger as unknown as Logger;
}

test("loadConfig: parses the status announce allowlist", () => {
  const config = loadConfig({
    INFY_STATUS_ANNOUNCE_ALLOWLIST: "LMS - ITK, Gerbang - ITK,11",
  });
  assert.deepEqual(config.core.statusAnnounceAllowlist, ["LMS - ITK", "Gerbang - ITK", "11"]);
});

test("loadConfig: refuses the guild id as an outage role because it is @everyone", () => {
  const guildId = "1407770304247500900";
  const config = loadConfig({
    INFY_DISCORD_GUILD_ID: guildId,
    INFY_OUTAGE_ROLE_ID: guildId,
  });
  assert.equal(config.core.outageRoleId, undefined);
  assert.ok(
    config.issues.some((issue) => issue.includes("guild/@everyone role id")),
    config.issues.join(" | "),
  );
});

test("StatusFeature: only allowlisted monitors are delivered", async () => {
  const skipped: number[] = [];
  const sent: string[] = [];
  const payload = (monitorId: string, displayName: string): string =>
    JSON.stringify({
      monitorId,
      displayName,
      url: null,
      fromStatus: "up",
      toStatus: "down",
      confirmedAtMs: 1,
      lastMessage: null,
      lastLatencyMs: null,
    });

  const repo = {
    getPendingAlerts: () => [
      { id: 1, monitorId: "7", kind: "transition", payloadJson: payload("7", "Resource - Memory"), attempts: 0 },
      { id: 2, monitorId: "11", kind: "transition", payloadJson: payload("11", "LMS - ITK"), attempts: 0 },
    ],
    markAlertSkipped: (id: number) => skipped.push(id),
    markAlertSent: () => {},
    requeueAlert: () => {},
  };

  const feature = new StatusFeature({
    kuma: { isConfigured: true } as never,
    db: {} as never,
    repo: repo as never,
    tracker: {} as never,
    sender: {
      send: async (_channelId: string, message: { embeds: Array<{ title: string }> }) => {
        sent.push(message.embeds[0].title);
        return { ok: true, messageId: "m1" };
      },
    } as never,
    alertChannelId: "c1",
    outageRoleId: null,
    announceAllowlist: ["LMS - ITK"],
    logger: fakeLogger(),
    refreshCooldownMs: 0,
    confirmWindowMs: 0,
    nowMs: () => 1,
  });

  const result = await feature.drainAlerts();
  assert.equal(result.delivered, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(skipped, [1]);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes("LMS - ITK"), sent[0]);
});
