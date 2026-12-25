/**
 * Compares deployments/testnet.json with the test network: what every recorded
 * transaction did, why the theft failed, and which code every contract runs. Needs no key.
 *
 *   npm run verify
 */

import { checkCode, checkSteps, checkTheft } from "./checks.ts";
import { readReport, readSums, run } from "./files.ts";
import { testNetwork } from "./testnet.ts";

const HORIZON = "https://horizon-testnet.stellar.org";

await run(async () => {
  const report = readReport();
  const network = testNetwork(process.env.RPC_URL);
  const horizon = process.env.HORIZON_URL ?? HORIZON;
  const steps = await checkSteps(report, horizon, network);
  const theft = await checkTheft(report, horizon, network);
  const contracts = await checkCode(report, readSums(), network);
  const all = [...steps, ...theft, ...contracts];
  for (const { what, problem, unknown } of all) {
    const [verdict, why] = problem ? ["FAIL", problem] : unknown ? ["  --", unknown] : ["PASS", ""];
    console.log(`${verdict}  ${what}${why && `: ${why}`}`);
  }
  for (const { outcome, what, error } of report.steps) {
    if (outcome === "refused") console.log(`  --  ${what}: ${error}. Refused in the simulation, so it is not on the ledger.`);
  }
  const wrong = all.filter(({ problem }) => problem).length;
  if (wrong > 0) throw new Error(`${wrong} of ${all.length} checks failed.`);
  console.log(`\nAll as recorded: ${steps.length} transactions and the code of ${contracts.length} contracts.`);
});
