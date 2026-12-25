/**
 * Opens a test loan from a smart account, and gives a bot's key a rule on a smart
 * account. The scripts run this in Node, the web page in the visitor's browser.
 */

import { Asset, type Keypair, Operation, type xdr } from "@stellar/stellar-sdk";
import { requestsToScVal } from "../src/chain.ts";
import { REQUEST } from "../src/plan.ts";
import { address, bool, byAddress, i128, list, struct, symbol, text, u32 } from "../src/scval.ts";
import { BORROW, ONE } from "./attempts.ts";
import type { Contracts } from "./report.ts";
import type { Signing, Testnet } from "./testnet.ts";

export const COLLATERAL = 8_000n * ONE;
export const DEBT = 560n * ONE;
export const USDC_LIMIT = 300n * ONE;
export const XLM_LIMIT = 500n * ONE;
/** About two months. */
const VALID_LEDGERS = 1_000_000;
/** The guard accepts no longer request list. */
const MOST_REQUESTS = 8;

/** Does one piece of work that sends at most one transaction. `what` says it in words and is never used twice. */
export type RunStep = <T>(what: string, work: (net: Testnet) => Promise<T>) => Promise<T>;

export interface NewLoan {
  /** Holds at least 9,100 XLM, which a new test account does. */
  owner: Keypair;
  contracts: Contracts;
  /** Hash of the uploaded smart account code. */
  accountCode: string;
}

/** What the bot may do with one token, in the token's smallest unit. */
export interface TokenLimit {
  token: string;
  symbol: string;
  /** Most the bot may repay in one call. */
  repay?: bigint;
  /** Most the bot may add as collateral in one call. */
  collateral?: bigint;
}

/** A smart account and the bot that gets a rule on it. The owner signs under a rule that may change the account. */
export interface NewBot {
  owner: Signing;
  bot: string;
  pool: string;
  blendGuard: string;
}

export const demoLimits = ({ usdc, xlm }: Contracts): TokenLimit[] => [
  { token: usdc, symbol: "USDC", repay: USDC_LIMIT },
  { token: xlm, symbol: "XLM", collateral: XLM_LIMIT },
];

/** The owner's signature on the account that `openLoan` made. Its first rule is the owner's. */
export const ownerOf = (account: string, signer: Keypair): Signing => ({ account, ruleId: 0, signer });

export async function openLoan(step: RunStep, { owner, contracts, accountCode }: NewLoan): Promise<string> {
  const { pool, usdc, xlm } = contracts;
  const account = await step("Smart account created", (net) => net.deploy(owner, accountCode, [delegated(owner.publicKey())]));
  const self = address(account);
  await step("9,000 XLM paid in", (net) =>
    net.invoke(owner, xlm, "transfer", [address(owner.publicKey()), self, i128(9_000n * ONE)]));
  await step("Pool allowed to take the 8,000 XLM", (net) => allow(net, ownerOf(account, owner), pool, xlm, COLLATERAL));
  const requests = requestsToScVal([
    { request_type: REQUEST.supplyCollateral, address: xlm, amount: COLLATERAL },
    { request_type: BORROW, address: usdc, amount: DEBT },
  ]);
  const args = [self, self, self, requests];
  await step("8,000 XLM lent, 560 USDC borrowed", (net) =>
    net.invokeAs(ownerOf(account, owner), { contract: pool, functionName: "submit_with_allowance", args }));
  return account;
}

/** Lets the bot's key call the pool, with nothing that looks inside the call. */
export function addPlainRule(step: RunStep, setup: NewBot): Promise<number> {
  return step("Bot key added with a plain rule", (net) => addRule(net, setup, "Plain", {}));
}

/** Lets the bot's key call the pool within BlendWarden's limits. The account hands the pool one call's worth of tokens. */
export async function installGuard(step: RunStep, setup: NewBot, limits: TokenLimit[]): Promise<number> {
  for (const { token, symbol, repay = 0n, collateral = 0n } of limits) {
    await step(`Pool allowed to take ${symbol}, up to the bot's limit`, (net) =>
      allow(net, setup.owner, setup.pool, token, repay + collateral));
  }
  const caps = (job: "repay" | "collateral") => {
    const listed = limits.filter((limit) => limit[job] !== undefined);
    return byAddress(Object.fromEntries(listed.map((limit) => [limit.token, i128(limit[job]!)])));
  };
  const jobs = limits.flatMap(({ repay, collateral }) => [repay, collateral]).filter((cap) => cap !== undefined);
  const params = struct({
    pool: address(setup.pool),
    repay: caps("repay"),
    collateral: caps("collateral"),
    // One request for each job, and the last one, which makes Blend check the loan.
    max_requests: u32(Math.min(jobs.length + 1, MOST_REQUESTS)),
    allow_claim: bool(false),
  });
  return step("Bot key added with BlendWarden", (net) => addRule(net, setup, "BlendWarden", { [setup.blendGuard]: params }));
}

/** Lets an ordinary account hold the test USDC, so that a theft would really arrive. */
export function acceptUsdc(net: Testnet, key: Keypair, usdcIssuer: string): Promise<void> {
  const operation = Operation.changeTrust({ asset: new Asset("USDC", usdcIssuer) });
  return net.sendClassic(key, [operation], [key], "accepting USDC");
}

async function allow(net: Testnet, owner: Signing, pool: string, token: string, amount: bigint): Promise<void> {
  const args = [address(owner.account), address(pool), i128(amount), u32(await expiry(net))];
  await net.invokeAs(owner, { contract: token, functionName: "approve", args });
}

async function addRule(net: Testnet, { owner, bot, pool }: NewBot, name: string, policies: Record<string, xdr.ScVal>): Promise<number> {
  const covers = list(symbol("CallContract"), address(pool));
  const args = [covers, text(name), u32(await expiry(net)), list(delegated(bot)), byAddress(policies)];
  const rule = await net.invokeAs(owner, { contract: owner.account, functionName: "add_context_rule", args });
  return (rule as { id: number }).id;
}

const expiry = async (net: Testnet): Promise<number> => (await net.network.ledger()) + VALID_LEDGERS;

const delegated = (publicKey: string): xdr.ScVal => list(symbol("Delegated"), address(publicKey));
