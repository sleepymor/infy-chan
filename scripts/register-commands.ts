/**
 * Register slash commands — run this once after updating command definitions.
 */

import { loadConfig, requireDiscord } from "../src/config.ts";
import { Logger } from "../src/utils/logger.ts";
import { registerSlashCommands } from "../src/discord/client.ts";
import { collectSecretCandidates } from "../src/utils/redact.ts";

async function main() {
  const config = loadConfig();
  const discordConfig = requireDiscord(config);
  const secrets = collectSecretCandidates([discordConfig.token]);
  const logger = new Logger({ level: "info", forbidden: secrets }, { service: "register-commands" });

  logger.info("registering slash commands", {
    application: discordConfig.applicationId,
    guilds: discordConfig.guildIds.length > 0 ? discordConfig.guildIds : "global",
  });

  await registerSlashCommands(discordConfig, logger);
  logger.info("done");
}

main().catch((error) => {
  console.error("fatal:", error);
  process.exit(1);
});
