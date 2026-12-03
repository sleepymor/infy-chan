import { test } from "node:test";
import assert from "node:assert/strict";

import { loadConfig, requireDiscord } from "../../src/config.ts";

const TOKEN = "test-token";
const APPLICATION_ID = "1564278166816694393";

test("loadConfig: merges the legacy guild id with additional guild ids", () => {
  const config = loadConfig({
    INFY_DISCORD_TOKEN: TOKEN,
    INFY_DISCORD_APPLICATION_ID: APPLICATION_ID,
    INFY_DISCORD_GUILD_ID: "1407770304247500900",
    INFY_DISCORD_GUILD_IDS: "1304158354142138519, 1407770304247500900",
  });
  const discord = requireDiscord(config);
  assert.deepEqual(discord.guildIds, ["1407770304247500900", "1304158354142138519"]);
  assert.equal(discord.guildId, "1407770304247500900");
  assert.deepEqual(config.issues, []);
});

test("loadConfig: keeps the legacy single guild id working", () => {
  const config = loadConfig({
    INFY_DISCORD_TOKEN: TOKEN,
    INFY_DISCORD_APPLICATION_ID: APPLICATION_ID,
    INFY_DISCORD_GUILD_ID: "1304158354142138519",
  });
  const discord = requireDiscord(config);
  assert.deepEqual(discord.guildIds, ["1304158354142138519"]);
  assert.equal(discord.guildId, "1304158354142138519");
});

test("loadConfig: drops invalid guild ids but keeps the valid ones", () => {
  const config = loadConfig({
    INFY_DISCORD_TOKEN: TOKEN,
    INFY_DISCORD_APPLICATION_ID: APPLICATION_ID,
    INFY_DISCORD_GUILD_IDS: "not-a-snowflake,1304158354142138519",
  });
  const discord = requireDiscord(config);
  assert.deepEqual(discord.guildIds, ["1304158354142138519"]);
  assert.ok(
    config.issues.some((issue) => issue.includes("not a valid Discord snowflake id")),
    config.issues.join(" | "),
  );
});
