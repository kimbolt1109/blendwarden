/**
 * Opens a test loan from a smart account and gives a bot key two rules for it: a
 * plain one, and one with BlendWarden. The demo script runs this in Node, the web
 * page in the visitor's browser.
 */

import { Asset, type Keypair, Operation, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { requestsToScVal } from "../src/chain.ts";
import { REQUEST } from "../src/plan.ts";
import { address, bool, byAddress, i128, list, struct, symbol, text, u32 } from "../src/scval.ts";
import { BORROW, ONE } from "./attempts.ts";
import type { Contracts, Loan } from "./report.ts";
import type { Testnet } from "./testnet.ts";

export const COLLATERAL = 8_000n * ONE;
export const DEBT = 560n * ONE;
export const USDC_LIMIT = 300n * ONE;
export const XLM_LIMIT = 500n * ONE;
/** About two months. */
const VALID_LEDGERS = 1_000_000;

export interface NewLoan {
  /** Holds at least 9,100 XLM, which a new test account does. */
  owner: Keypair;
  keeper: Keypair;
  contracts: Contracts;
  /** Hash of the uploaded smart account code. */
  accountCode: Uint8Array;
}

export async function openLoan(
  net: Testnet,
  { owner, keeper, contracts, accountCode }: NewLoan,
  done: (what: string, hash: string) => void = () => {},
): Promise<Loan> {
  const { pool, usdc, xlm, blendGuard } = contracts;
  const step = async <T>(what: string, work: Promise<T>): Promise<T> => {
    const result = await work;
    done(what, net.lastHash);
    return result;
  };
  const account = await step("Smart account created", net.deploy(owner, accountCode, [delegated(owner)]));
  const self = address(account);
  const byOwner = (contract: string, functionName: string, args: xdr.ScVal[]) =>
    net.invokeAs(account, 0, owner, { contract, functionName, args });

  await step("9,000 XLM paid in", net.invoke(owner, xlm, "transfer", [address(owner.publicKey()), self, i128(9_000n * ONE)]));
  const until = u32((await net.server.getLatestLedger()).sequence + VALID_LEDGERS);
  await step("Pool allowed to take XLM, up to a limit", byOwner(xlm, "approve", [self, address(pool), i128(COLLATERAL + XLM_LIMIT), until]));
  await step("Pool allowed to take USDC, up to a limit", byOwner(usdc, "approve", [self, address(pool), i128(USDC_LIMIT), until]));
  const requests = requestsToScVal([
    { request_type: REQUEST.supplyCollateral, address: xlm, amount: COLLATERAL },
    { request_type: BORROW, address: usdc, amount: DEBT },
  ]);
  await step("8,000 XLM lent, 560 USDC borrowed", byOwner(pool, "submit_with_allowance", [self, self, self, requests]));

  const limits = struct({
    pool: address(pool),
    caps: byAddress({ [usdc]: i128(USDC_LIMIT), [xlm]: i128(XLM_LIMIT) }),
    max_requests: u32(4),
    allow_claim: bool(true),
  });
  const addRule = async (name: string, policies: Record<string, xdr.ScVal>): Promise<number> => {
    const covers = list(symbol("CallContract"), address(pool));
    const rule = await byOwner(account, "add_context_rule", [covers, text(name), until, list(delegated(keeper)), byAddress(policies)]);
    return (scValToNative(rule) as { id: number }).id;
  };
  const plainRule = await step("Bot key added with a plain rule", addRule("Plain", {}));
  const guardedRule = await step("Bot key added with BlendWarden", addRule("BlendWarden", { [blendGuard]: limits }));
  return { account, plainRule, guardedRule };
}

/** Lets an ordinary account hold the test USDC, so that a theft would really arrive. */
export function acceptUsdc(net: Testnet, key: Keypair, usdcIssuer: string): Promise<void> {
  return net.sendClassic(key, [Operation.changeTrust({ asset: new Asset("USDC", usdcIssuer) })], [key]);
}

function delegated(key: Keypair): xdr.ScVal {
  return list(symbol("Delegated"), address(key.publicKey()));
}
