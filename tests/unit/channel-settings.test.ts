import { test } from "node:test";
import assert from "node:assert/strict";

import type { CoreConfig } from "../../src/config.ts";
import type { KvRepo } from "../../src/database/repos.ts";
import { ChannelSettings } from "../../src/services/channel-settings.ts";

function makeSettings(announcement: string | undefined, alert: string | undefined) {
  const store = new Map<string, string>();
  const kv = {
    get: (key: string) => store.get(key) ?? null,
    set: (key: string, value: string) => {
      store.set(key, value);
    },
    delete: (key: string) => store.delete(key),
  } as unknown as KvRepo;
  const core = {
    announcementChannelId: announcement,
    alertChannelId: alert,
    securityChannelId: undefined,
    repoChannelId: undefined,
  } as unknown as CoreConfig;
  return { settings: new ChannelSettings({ kv, core }), store };
}

test("ChannelSettings: itk prefers the announcement channel, then the alert channel", () => {
  const withAnnouncement = makeSettings("ann", "alerts");
  assert.equal(withAnnouncement.settings.resolve("itk"), "ann");
  assert.equal(withAnnouncement.settings.describe("itk").source, "env");

  const withoutAnnouncement = makeSettings(undefined, "alerts");
  assert.equal(withoutAnnouncement.settings.resolve("itk"), "alerts");
  assert.equal(withoutAnnouncement.settings.describe("itk").source, "fallback");
});

test("ChannelSettings: security and repo never inherit the alert channel", () => {
  const { settings } = makeSettings(undefined, "alerts");
  assert.equal(settings.resolve("security"), null);
  assert.equal(settings.resolve("repo"), null);
  assert.equal(settings.describe("security").source, "unset");
});

test("ChannelSettings: a runtime override wins and reset restores the env default", () => {
  const { settings } = makeSettings("ann", "alerts");
  const pinned = settings.set("announcement", "other", "admin");
  assert.equal(pinned.channelId, "other");
  assert.equal(pinned.source, "runtime");
  assert.equal(settings.resolve("announcement"), "other");

  const reset = settings.reset("announcement", "admin");
  assert.equal(reset.channelId, "ann");
  assert.equal(reset.source, "env");
});
