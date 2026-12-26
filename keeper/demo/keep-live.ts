/**
 * Keeps the demo's contracts live on the test network for about five months more. A contract
 * that nobody renews is archived there after a week, and then `npm run verify` cannot read
 * its code. Anyone may pay for this, so it uses a throwaway key.
 *
 *   npm run keep-live
 */

import { Keypair } from "@stellar/stellar-sdk";
import { readReport, run } from "./files.ts";
import { codeKeys, contractKeys } from "./lifetime.ts";
import { Testnet, testNetwork } from "./testnet.ts";

await run(async () => {
  const report = readReport();
  const testnet = new Testnet(testNetwork(process.env.RPC_URL));
  const payer = Keypair.random();
  await testnet.fund(payer.publicKey());
  for (const [what, keys] of [["contracts", contractKeys(report)], ["code files", codeKeys(report)]] as const) {
    await testnet.keepLive(payer, keys);
    console.log(`Renewed ${keys.length} ${what}: https://stellar.expert/explorer/testnet/tx/${testnet.lastHash}`);
  }
});
