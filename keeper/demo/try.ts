/**
 * Opens a test loan of your own on the demo's Blend pool, with BlendWarden installed, and
 * writes the bot's settings to keeper/.env. Takes about a minute.
 *
 *   npm run try
 *   npm start -- --once
 */

import { fileURLToPath } from "node:url";
import { readReport, run } from "./files.ts";
import { checkEnvFile, openTrial, writeEnvFile } from "./setup.ts";
import { testNetwork } from "./testnet.ts";

const ENV_FILE = fileURLToPath(new URL("../.env", import.meta.url));

await run(async () => {
  checkEnvFile(ENV_FILE);
  console.log("Opening a test loan: 8,000 XLM lent, 560 USDC borrowed");
  writeEnvFile(ENV_FILE, await openTrial(testNetwork(process.env.RPC_URL), readReport(), console.log));
  console.log("\nThe bot's settings are in keeper/.env. It acts below a health of 1.25, and this loan is at about 1.22.");
  console.log("Let the bot do its job: npm start -- --once");
});
