/** What `npm run demo` records in deployments/testnet.json. */

export type Contracts = Record<"pool" | "oracle" | "usdc" | "xlm" | "blendGuard", string>;

export interface Loan {
  account: string;
  /** Two rules for the same bot key: without and with BlendWarden. */
  plainRule: number;
  guardedRule: number;
}

export interface Step {
  id: string;
  what: string;
  hash?: string;
  /** Set when the network refused the call, as it should for an attack. */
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
