/**
 * How many OpenZeppelin smart accounts changed their rules or signers on Stellar's main
 * network in the last week, how many of them run OpenZeppelin's own v0.8.0 account, and how
 * many hold anything in a Blend pool. It only reads public data, and needs no key.
 *
 *   node research/smart-accounts.ts
 */

import { Networks } from "@stellar/stellar-sdk";
import { run } from "../demo/files.ts";
import { Network } from "../src/network.ts";
import { codeOf, positionsOf } from "./accounts.ts";
import { readWeek } from "./events.ts";

const PUBLIC_RPC = "https://mainnet.sorobanrpc.com";

/**
 * What OpenZeppelin's smart account library reports. An account that only sends payments
 * reports none of it, and an account of another make that copied the names is counted too.
 */
const ACCOUNT_EVENTS = ["context_rule_added", "context_rule_removed", "signer_registered", "policy_registered", "policy_added"];

/** OpenZeppelin's own v0.8.0 account, from docs/deployments-stellar-accounts-0.8-2026-10-25.md in github.com/stellar/smart-account-kit. */
const ACCOUNT_V0_8_0 = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";

const BLEND_POOLS = {
  "Fixed v2.1": "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO",
  Fixed: "CAJJZSGMMM3PD7N33TAPHGBUGTB43OC73HVIK2L2G6BNGGGYOSSYBXBD",
  YieldBlox: "CCCCIQSDILITHMM7PBSLVDT5MISSY7R26MNZXCX4H7J5JQ5FPIYOGYFS",
};

await run(async () => {
  const network = new Network(process.env.RPC_URL ?? PUBLIC_RPC, Networks.PUBLIC);
  console.error(`Asking ${network.url}. This takes about a minute.`);
  const { first, last, events } = await readWeek(network, ACCOUNT_EVENTS);
  const accounts = [...new Set(events.map(({ contract }) => contract))];
  const codes = [...(await codeOf(network, accounts)).values()];
  const unchanged = codes.filter((hash) => hash === ACCOUNT_V0_8_0).length;

  console.log(`OpenZeppelin smart accounts on Stellar's main network
From ledger ${first.ledger} (${first.time}) to ledger ${last.ledger} (${last.time}).

${accounts.length} accounts added or removed a rule, a signer or a policy.
${unchanged} of them run OpenZeppelin's own v0.8.0 account, unchanged.
All of them together run ${new Set(codes).size} different builds. Some of the others may use v0.8.0 too.
`);
  for (const [name, pool] of Object.entries(BLEND_POOLS)) {
    const positions = [...(await positionsOf(network, pool, accounts)).values()];
    const borrowers = positions.filter(({ liabilities }) => liabilities.size > 0).length;
    console.log(`Blend pool "${name}": ${positions.length} of them hold a position, ${borrowers} of them owe something.`);
  }
});
