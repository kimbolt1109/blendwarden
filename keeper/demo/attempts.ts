/** What a thief with the bot's key would try. The demo script and the web page share this list. */

import type { xdr } from "@stellar/stellar-sdk";
import { requestsToScVal } from "../src/chain.ts";
import { REQUEST, type Request } from "../src/plan.ts";
import { address, i128 } from "../src/scval.ts";
import type { Contracts } from "./report.ts";

export const ONE = 10_000_000n;
export const WITHDRAW_COLLATERAL = 3;
export const BORROW = 4;

export interface Attempt {
  id: string;
  what: string;
  /** What it would mean if it worked. */
  ifItWorks: string;
  helpsOwner: boolean;
  contract: string;
  functionName: string;
  args: xdr.ScVal[];
}

export function attempts({ pool, usdc, xlm }: Contracts, thief: string, account: string): Attempt[] {
  const submit = (to: string, request: Request) => ({
    contract: pool,
    functionName: "submit_with_allowance",
    args: submitArgs(account, to, [request]),
  });
  return [
    {
      id: "steal",
      what: "Withdraw 500 XLM of collateral to the thief",
      ifItWorks: "The thief has 500 of your XLM.",
      helpsOwner: false,
      ...submit(thief, { request_type: WITHDRAW_COLLATERAL, address: xlm, amount: 500n * ONE }),
    },
    {
      id: "borrow",
      what: "Borrow 10 USDC more and send it to the thief",
      ifItWorks: "The thief has 10 USDC, and you owe it to the pool.",
      helpsOwner: false,
      ...submit(thief, { request_type: BORROW, address: usdc, amount: 10n * ONE }),
    },
    {
      id: "weaken",
      what: "Withdraw 500 XLM to your own account",
      ifItWorks: "Nothing is stolen, but your loan is easier to liquidate.",
      helpsOwner: false,
      ...submit(account, { request_type: WITHDRAW_COLLATERAL, address: xlm, amount: 500n * ONE }),
    },
    {
      id: "transfer",
      what: "Send 10 USDC from your account to the thief",
      ifItWorks: "The thief has 10 of your USDC.",
      helpsOwner: false,
      contract: usdc,
      functionName: "transfer",
      args: [address(account), address(thief), i128(10n * ONE)],
    },
    {
      id: "repay",
      what: "Repay 10 USDC of your debt, from your own account",
      ifItWorks: "Your loan is a little safer. This is what the key is for.",
      helpsOwner: true,
      ...submit(account, { request_type: REQUEST.repay, address: usdc, amount: 10n * ONE }),
    },
  ];
}

export function submitArgs(account: string, to: string, requests: Request[]): xdr.ScVal[] {
  return [address(account), address(account), address(to), requestsToScVal(requests)];
}
