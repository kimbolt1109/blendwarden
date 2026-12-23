/** What `npm run demo` records in deployments/testnet.json. */

export interface Loan {
  account: string;
  ruleId: number;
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
  contracts: Record<"pool" | "oracle" | "usdc" | "xlm" | "blendGuard", string>;
  wasmSha256: Record<string, string>;
  /** Same loan, same keeper key. Only the guard differs. */
  loans: { unguarded: Loan; guarded: Loan; rescued: Loan };
  thief: string;
  steps: Step[];
}
