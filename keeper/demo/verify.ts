/**
 * Looks up every transaction the demo recorded on public testnet and checks that it
 * succeeded. Needs no key.
 *
 *   npm run verify
 */

import { readFileSync } from "node:fs";
import type { Report } from "./report.ts";

const HORIZON = process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org";
const report = JSON.parse(
  readFileSync(new URL("../../deployments/testnet.json", import.meta.url), "utf8"),
) as Report;

let failed = 0;
for (const step of report.steps) {
  if (!step.hash) {
    console.log(`  --  ${step.id.padEnd(4)} ${step.what}: ${step.error} (refused before it reached the ledger)`);
    continue;
  }
  const response = await fetch(`${HORIZON}/transactions/${step.hash}`);
  const found = response.ok ? ((await response.json()) as { successful: boolean }) : undefined;
  const pass = found?.successful === true;
  if (!pass) failed++;
  console.log(`${pass ? "PASS" : "FAIL"}  ${step.id.padEnd(4)} ${step.what}  ${step.hash}`);
}
console.log(failed === 0 ? "Every recorded transaction succeeded on testnet." : `${failed} did not match.`);
process.exitCode = failed === 0 ? 0 : 1;
