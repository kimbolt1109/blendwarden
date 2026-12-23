/**
 * Watches one loan and prints one JSON line per decision.
 *
 *   node src/main.ts            watch and act
 *   node src/main.ts --once     one round
 *   node src/main.ts --dry-run  decide, but send nothing
 */

import { Keypair, Networks } from "@stellar/stellar-sdk";
import { setTimeout as sleep } from "node:timers/promises";
import { Chain } from "./chain.ts";
import { SCALE, plan } from "./plan.ts";
import type { SendResult } from "./send.ts";

const flags = new Set(process.argv.slice(2));
const network = process.env.NETWORK ?? "testnet";
const dryRun = flags.has("--dry-run");
if (network === "mainnet" && !dryRun) {
  throw new Error("BlendWarden is unaudited. On mainnet it only runs with --dry-run.");
}

const chain = new Chain(
  {
    rpcUrl: process.env.RPC_URL ?? "https://soroban-testnet.stellar.org",
    networkPassphrase: network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
    pool: required("POOL_ID"),
    account: required("ACCOUNT_ID"),
    guard: required("GUARD_ID"),
    ruleId: Number(required("RULE_ID")),
  },
  Keypair.fromSecret(required("KEEPER_SECRET")),
);
const thresholds = { trigger: factor("HF_TRIGGER", "1.10"), target: factor("HF_TARGET", "1.25") };
const intervalMs = Number(process.env.INTERVAL_SECONDS ?? 5) * 1000;

do {
  const started = Date.now();
  try {
    await round();
  } catch (error) {
    print({ decision: "error", error: error instanceof Error ? error.message : String(error) });
    if (flags.has("--once")) process.exitCode = 1;
  }
  if (!flags.has("--once")) await sleep(Math.max(0, intervalMs - (Date.now() - started)));
} while (!flags.has("--once"));

async function round(): Promise<void> {
  const snapshot = await chain.snapshot();
  const decision = plan(snapshot, thresholds);
  let outcome: SendResult | { status: "nothing_to_send" | "dry_run" } = { status: "nothing_to_send" };
  if (decision.requests.length > 0) {
    outcome = dryRun ? { status: "dry_run" } : await chain.submit(decision.requests);
  }
  print({
    ledger: snapshot.ledger,
    poolStatus: snapshot.poolStatus,
    auctionOpen: snapshot.auctionOpen,
    decision: decision.reason,
    healthBefore: readable(decision.healthBefore),
    healthExpected: readable(decision.healthAfter),
    reachesTarget: decision.reachesTarget,
    requests: decision.requests.map((r) => ({ ...r, amount: r.amount.toString() })),
    ...outcome,
  });
}

function print(line: Record<string, unknown>): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...line }));
}

function readable(health: bigint | null): number | null {
  return health === null ? null : Number(health) / Number(SCALE);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. See .env.example.`);
  return value;
}

function factor(name: string, fallback: string): bigint {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value < 1) throw new Error(`${name} must be a number of at least 1.`);
  return BigInt(Math.round(value * Number(SCALE)));
}
