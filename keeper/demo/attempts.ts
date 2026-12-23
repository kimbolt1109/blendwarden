/** What a thief with the keeper key would try. The demo script and the web page share this list. */

import type { xdr } from "@stellar/stellar-sdk";
import { requestsToScVal } from "../src/chain.ts";
import { REQUEST, type Request } from "../src/plan.ts";
import { address, i128 } from "../src/scval.ts";
import type { Report } from "./report.ts";

export const ONE = 10_000_000n;
export const WITHDRAW_COLLATERAL = 3;
export const BORROW = 4;

export interface Attempt {
  id: string;
  what: string;
  /** What it would mean if it worked. */
  ifItWorks: string;
  contract: string;
  functionName: string;
  args: xdr.ScVal[];
}

export function attempts({ contracts, thief }: Pick<Report, "contracts" | "thief">, account: string): Attempt[] {
  const { pool, usdc, xlm } = contracts;
  const submit = (to: string, request: Request) => ({
    contract: pool,
    functionName: "submit_with_allowance",
    args: submitArgs(account, to, [request]),
  });
  return [
    {
      id: "steal",
      what: "Withdraw 500 XLM of collateral to yourself",
      ifItWorks: "You have 500 XLM of someone else's money.",
      ...submit(thief, { request_type: WITHDRAW_COLLATERAL, address: xlm, amount: 500n * ONE }),
    },
    {
      id: "borrow",
      what: "Borrow 10 USDC more and send it to yourself",
      ifItWorks: "You have 10 USDC, and the owner has to pay it back.",
      ...submit(thief, { request_type: BORROW, address: usdc, amount: 10n * ONE }),
    },
    {
      id: "weaken",
      what: "Withdraw 500 XLM to the owner's own account",
      ifItWorks: "Nothing is stolen, but the loan is now easier to liquidate.",
      ...submit(account, { request_type: WITHDRAW_COLLATERAL, address: xlm, amount: 500n * ONE }),
    },
    {
      id: "transfer",
      what: "Send 10 USDC from the account to yourself",
      ifItWorks: "You have 10 USDC of someone else's money.",
      contract: usdc,
      functionName: "transfer",
      args: [address(account), address(thief), i128(10n * ONE)],
    },
    {
      id: "repay",
      what: "Repay 10 USDC of the owner's debt, from the owner's account",
      ifItWorks: "The loan is a little safer. This is what the key is for.",
      ...submit(account, { request_type: REQUEST.repay, address: usdc, amount: 10n * ONE }),
    },
  ];
}

export function submitArgs(account: string, to: string, requests: Request[]): xdr.ScVal[] {
  return [address(account), address(account), address(to), requestsToScVal(requests)];
}
