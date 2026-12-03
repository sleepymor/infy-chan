/**
 * Doctor — config validation and environment check.
 * Runs without starting the bot or connecting to Discord.
 */

import { loadConfig, configSummary } from "../src/config.ts";
import { formatInZone, zoneAbbr } from "../src/utils/time.ts";
import { openDatabase } from "../src/database/index.ts";

function main() {
  console.log("=== Infy-chan Doctor ===\n");

  const config = loadConfig();

  console.log("Configuration:");
  for (const line of configSummary(config)) {
    console.log(`  ${line}`);
  }
  console.log();

  if (config.issues.length > 0) {
    console.log("⚠ Configuration issues:");
    for (const issue of config.issues) {
      console.log(`  - ${issue}`);
    }
    console.log();
  }

  if (config.missingForLive.length > 0) {
    console.log("⚠ Missing settings for live operation:");
    for (const name of config.missingForLive) {
      console.log(`  - ${name}`);
    }
    console.log("\nFill these in .env to connect the bot to Discord.");
    console.log();
  }

  console.log("Timezone check:");
  const nowMs = Date.now();
  try {
    const formatted = formatInZone(nowMs, config.core.timezone);
    const abbr = zoneAbbr(config.core.timezone);
    console.log(`  ${config.core.timezone} → ${formatted} ${abbr}`);
  } catch (error) {
    console.log(`  ✗ ${config.core.timezone} is not a valid IANA timezone`);
  }
  console.log();

  console.log("Database check:");
  try {
    const db = openDatabase(config.core.dbPath, () => {});
    console.log(`  ✓ ${config.core.dbPath} is ready (schema v${db.raw.prepare("PRAGMA user_version").get().user_version})`);
    db.close();
  } catch (error) {
    console.log(`  ✗ database failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  console.log();

  const allGood = config.issues.length === 0 && config.missingForLive.length === 0;
  if (allGood) {
    console.log("✓ All checks passed. Run `npm start` to launch the bot.");
  } else {
    console.log("✗ Fix the issues above before starting the bot.");
    process.exit(1);
  }
}

main();
