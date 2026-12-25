/** What `npm run demo` records in deployments/testnet.json. */

export type Contracts = Record<"pool" | "oracle" | "usdc" | "xlm" | "blendGuard" | "comet" | "backstop" | "poolFactory", string>;

export interface Loan {
  account: string;
  /** Two rules for the same bot key: without and with BlendWarden. */
  plainRule: number;
  guardedRule: number;
}

export interface Step {
  id: string;
  /** The theft that was sent under both rules, what else the thief tried, and the bot at work. */
  part: "theft" | "attempt" | "rescue";
  what: string;
  /**
   * "sent": it is on the ledger and worked. "failed": it is on the ledger, and a contract
   * stopped it. "refused": a contract refused it in the simulation, so it was never sent.
   */
  outcome: "sent" | "failed" | "refused";
  hash?: string;
  /** The error code the contract gave. */
  code?: number;
  error?: string;
}

export interface Report {
  network: "testnet";
  createdAt: string;
  contracts: Contracts;
  usdcIssuer: string;
  wasmSha256: Record<string, string>;
  loans: Loan[];
  steps: Step[];
}
