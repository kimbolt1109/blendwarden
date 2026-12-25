/** What a thief with the bot's key would try. The demo script and the web page share this list. */

import type { xdr } from "@stellar/stellar-sdk";
import { requestsToScVal } from "../src/chain.ts";
import { explain } from "../src/errors.ts";
import { REQUEST, type Request, oneUnitBack } from "../src/plan.ts";
import { address, i128 } from "../src/scval.ts";
import type { Passes, Refused, Trouble } from "../src/send.ts";
import type { Contracts } from "./report.ts";
import type { Call } from "./testnet.ts";

export const ONE = 10_000_000n;
export const BORROW = 4;

export interface Attempt extends Call {
  id: "steal" | "borrow" | "weaken" | "transfer" | "push" | "unchecked" | "repay";
  what: string;
  /** What it would mean if it worked. */
  ifItWorks: string;
  /** The error code BlendWarden's rule has to answer with. Missing for the one call the key is for. */
  refusedWith?: number;
}

export function attempts({ pool, usdc, xlm }: Contracts, thief: string, account: string): Attempt[] {
  const withdraw500: Request = { request_type: REQUEST.withdrawCollateral, address: xlm, amount: 500n * ONE };
  const repay10: Request = { request_type: REQUEST.repay, address: usdc, amount: 10n * ONE };
  return [
    {
      id: "steal",
      what: "Withdraw 500 XLM of collateral to the thief",
      ifItWorks: "The thief has 500 of your XLM.",
      refusedWith: 4206,
      ...submitCall(pool, account, [withdraw500], thief),
    },
    {
      id: "borrow",
      what: "Borrow 10 USDC more and send it to the thief",
      ifItWorks: "The thief has 10 USDC, and you owe it to the pool.",
      refusedWith: 4206,
      ...submitCall(pool, account, [{ request_type: BORROW, address: usdc, amount: 10n * ONE }], thief),
    },
    {
      id: "weaken",
      what: "Withdraw 500 XLM to your own account",
      ifItWorks: "Nothing is stolen, but your loan is easier to liquidate.",
      refusedWith: 4209,
      ...submitCall(pool, account, [withdraw500]),
    },
    {
      id: "transfer",
      what: "Send 10 USDC from your account to the thief",
      ifItWorks: "The thief has 10 of your USDC.",
      refusedWith: 3002,
      contract: usdc,
      functionName: "transfer",
      args: [address(account), address(thief), i128(10n * ONE)],
    },
    {
      id: "push",
      what: "Lend 10 of your USDC to the pool as collateral",
      ifItWorks: "Nothing is stolen yet. In a crash, whoever liquidates your loan gets these USDC too.",
      refusedWith: 4210,
      ...submitCall(pool, account, [{ request_type: REQUEST.supplyCollateral, address: usdc, amount: 10n * ONE }, oneUnitBack(xlm)]),
    },
    {
      id: "unchecked",
      what: "Repay 10 USDC without the last request, the one that makes Blend check the loan",
      ifItWorks: "Nothing is stolen yet. But in a crash the thief could fill your loan with your own money and then buy it.",
      refusedWith: 4214,
      ...submitCall(pool, account, [repay10]),
    },
    {
      id: "repay",
      what: "Repay 10 USDC of your debt, from your own account",
      ifItWorks: "Your loan is a little safer. This is what the key is for.",
      ...submitCall(pool, account, [repay10, oneUnitBack(xlm)]),
    },
  ];
}

/** Requests to the pool. What comes out of the loan goes to `to`. */
export function submitCall(pool: string, account: string, requests: Request[], to = account): Call {
  const args: xdr.ScVal[] = [address(account), address(account), address(to), requestsToScVal(requests)];
  return { contract: pool, functionName: "submit_with_allowance", args };
}

/** Stops the demo unless the call was refused for the reason we claim. */
export function expectRefusal(what: string, code: number, answer: Passes | Refused | Trouble): { code: number; error: string } {
  if (answer.status === "passes") throw new Error(`The network let this through: ${what}`);
  if (answer.status === "trouble") throw new Error(`No clear answer to "${what}": ${answer.error}`);
  if (answer.code !== code) throw new Error(`"${what}" was refused for another reason. Expected ${explain(code)}, got ${answer.error}`);
  return { code, error: answer.error };
}
