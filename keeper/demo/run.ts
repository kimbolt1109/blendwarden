/**
 * Tells the whole story on Stellar's test network and writes deployments/testnet.json.
 * Sends about 55 transactions, one after the other. If it stops, run it again and it continues where it stopped.
 *
 *   npm run demo
 */

import { fileURLToPath } from "node:url";
import { run, writeReport } from "./files.ts";
import { Progress } from "./progress.ts";
import { runDemo } from "./scenario.ts";
import { testNetwork } from "./testnet.ts";

const FILE = ".demo-progress.jsonl";

await run(async () => {
  const progress = new Progress(fileURLToPath(new URL(`../${FILE}`, import.meta.url)));
  if (progress.isResumed) console.log("Continuing where the last run stopped.\n");
  writeReport(await runDemo(testNetwork(process.env.RPC_URL), progress, console.log));
  progress.delete();
  console.log("\nSaved to deployments/testnet.json. Check it with: npm run verify");
}, `Run npm run demo again to continue, or delete keeper/${FILE} first to start over.`);
