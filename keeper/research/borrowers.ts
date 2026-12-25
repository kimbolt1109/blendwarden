/**
 * Who used Blend's pool "Fixed v2.1" on Stellar's main network in the last week, and how
 * many loans were liquidated. It only reads public data, and needs no key.
 *
 *   node research/borrowers.ts
 */

import type { PoolOracle, PoolV2 } from "@blend-capital/blend-sdk";
import { Networks } from "@stellar/stellar-sdk";
import { run } from "../demo/files.ts";
import { readPool } from "../src/chain.ts";
import { Network } from "../src/network.ts";
import { isContract, positionsOf, smartAccountsAmong } from "./accounts.ts";
import { LOAN_EVENTS, type Liquidation, type Loans, countLiquidations, countLoans } from "./activity.ts";
import { readWeek } from "./events.ts";

const POOL = "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO";
const PUBLIC_RPC = "https://mainnet.sorobanrpc.com";

await run(async () => {
  const network = new Network(process.env.RPC_URL ?? PUBLIC_RPC, Networks.PUBLIC);
  console.error(`Asking ${network.url}. This takes about a minute.`);
  const { first, last, events } = await readWeek(network, LOAN_EVENTS, POOL);
  console.error("Looking up the accounts, the loans and the prices.");
  const loans = countLoans(events);
  const smart = await smartAccountsAmong(network, [...loans.all]);
  const pool = await readPool(network, POOL);
  const { oracle } = await network.ask(async () => ({ oracle: await pool.loadOracle(), latestLedger: Infinity }));
  const value = valuer(pool, oracle);

  console.log(`Blend pool "${pool.metadata.name}" on Stellar's main network
${POOL}
From ledger ${first.ledger} (${first.time}) to ledger ${last.ledger} (${last.time}).
A public server keeps no more than this.
`);
  printAccounts(loans, smart);
  printLiquidations(countLiquidations(events), value);
  await printOpenLoans(network, pool, loans, value);
});

interface Valuer {
  lent: (amount: bigint, token: string) => number;
  owed: (amount: bigint, token: string) => number;
}

/** Turns the pool's own units into dollars, at the price the pool uses now. */
function valuer(pool: PoolV2, oracle: PoolOracle): Valuer {
  const price = (token: string): number => {
    const found = oracle.getPriceFloat(token);
    if (found === undefined) throw new Error(`The pool has no price for ${token} at the moment.`);
    return found;
  };
  return {
    lent: (amount, token) => pool.reserves.get(token)!.toAssetFromBTokenFloat(amount) * price(token),
    owed: (amount, token) => pool.reserves.get(token)!.toAssetFromDTokenFloat(amount) * price(token),
  };
}

function printAccounts({ borrowed, repaid, addedCollateral, all, passingThrough }: Loans, smart: Set<string>): void {
  const row = (label: string, accounts: Set<string>): string[] => {
    const contracts = [...accounts].filter(isContract);
    return [label, ...[accounts.size, contracts.length, contracts.filter((id) => smart.has(id)).length].map(String)];
  };
  const rows = [
    ["Different accounts that", "all", "contracts", "smart accounts"],
    row("borrowed", borrowed),
    row("repaid", repaid),
    row("added collateral", addedCollateral),
    row("did any of these", all),
    row("only repaid a debt they took in the same transaction", passingThrough),
  ];
  for (const [label, ...numbers] of rows) console.log(label!.padEnd(53) + numbers.map((cell) => cell.padStart(16)).join(""));
  console.log("A smart account is a contract that exports __check_auth. Only those can use a policy.\n");
}

function printLiquidations({ opened, cancelled, filled }: ReturnType<typeof countLiquidations>, value: Valuer): void {
  console.log(`Liquidations: ${opened.length} opened, ${cancelled.length} cancelled, ${filled.length} filled.`);
  const line = (what: string, { time, tx, account, collateral, debt }: Liquidation): void => {
    const size = `${dollars(sum(collateral, value.lent))} of collateral for ${dollars(sum(debt, value.owed))} of debt`;
    console.log(`  ${time} ${what} ${size}, account ${account}\n    https://stellar.expert/explorer/public/tx/${tx}`);
  };
  for (const auction of opened) line("opened:", auction);
  for (const { time, account, tx } of cancelled) console.log(`  ${time} cancelled, account ${account}\n    https://stellar.expert/explorer/public/tx/${tx}`);
  for (const auction of filled) line("filled:", auction);
  console.log("Dollar values use the pool's prices now, not those of that day.\n");
}

async function printOpenLoans(network: Network, pool: PoolV2, { all }: Loans, value: Valuer): Promise<void> {
  const tokenAt = new Map([...pool.reserves.values()].map(({ config, assetId }) => [config.index, assetId]));
  const positions = await positionsOf(network, POOL, [...all]);
  const debts = [...positions]
    .map(([account, { liabilities }]) => ({
      account,
      debt: [...liabilities].reduce((total, [index, amount]) => total + value.owed(amount, tokenAt.get(index)!), 0),
    }))
    .filter(({ debt }) => debt > 0)
    .sort((a, b) => b.debt - a.debt);
  const poolDebt = [...pool.reserves.values()].reduce((total, { data, assetId }) => total + value.owed(data.dSupply, assetId), 0);
  const theirs = debts.reduce((total, { debt }) => total + debt, 0);
  console.log(`Everybody together owes the pool ${dollars(poolDebt)} now.`);
  console.log(`${debts.length} of the ${all.size} accounts above have an open loan now: ${dollars(theirs)}.`);
  if (debts[0]) console.log(`The largest one is ${dollars(debts[0].debt)}, owed by ${debts[0].account}.`);
}

function sum(amounts: Record<string, bigint>, value: (amount: bigint, token: string) => number): number {
  return Object.entries(amounts).reduce((total, [token, amount]) => total + value(amount, token), 0);
}

function dollars(amount: number): string {
  return amount.toLocaleString("en-US", { style: "currency", currency: "USD" });
}
