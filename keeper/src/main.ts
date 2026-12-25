/**
 * Watches one loan and prints one JSON line per decision.
 *
 *   npm start                  watch and act
 *   npm start -- --once        one round, with exit code 1 if something went wrong, if the
 *                              loan needs help that the bot cannot give, or if its rule has ended
 *   npm start -- --dry-run     decide, but send nothing
 */

import { setTimeout as sleep } from "node:timers/promises";
import { Networks } from "@stellar/stellar-sdk";
import { Chain } from "./chain.ts";
import { messageOf } from "./errors.ts";
import { Network } from "./network.ts";
import { type Amount, SCALE, plan } from "./plan.ts";
import { isRuleOver, warnings } from "./ready.ts";
import { type Outcome, isOpen, isSent } from "./send.ts";
import { type Settings, readSettings } from "./settings.ts";

const flags = new Set(process.argv.slice(2));
const isOnce = flags.has("--once");
const isDryRun = flags.has("--dry-run");
const { rpcUrl, passphrase, target, keeper, thresholds, intervalMs } = settings();
const chain = new Chain(new Network(rpcUrl, passphrase), target, keeper);

do {
  const started = Date.now();
  let isFine = false;
  try {
    isFine = await round();
  } catch (error) {
    print({ decision: "error", error: messageOf(error) });
  }
  if (isOnce) process.exitCode = isFine ? 0 : 1;
  else await sleep(Math.max(0, intervalMs - (Date.now() - started)));
} while (!isOnce);

/** False when a call was refused or got lost, and when the bot could not have helped. */
async function round(): Promise<boolean> {
  const earlier = await chain.settle();
  if (earlier) print({ decision: "look_up_last_call", ...summary(earlier) });
  if (earlier && isOpen(earlier)) return false;

  const snapshot = await chain.snapshot();
  const decision = plan(snapshot, thresholds);
  const ahead = warnings(snapshot);
  const outcome = decision.requests.length > 0 && !isDryRun ? await chain.submit(decision.requests) : undefined;
  print({
    ledger: snapshot.ledger,
    poolStatus: snapshot.poolStatus,
    auctionOpen: snapshot.auctionOpen,
    decision: decision.reason,
    healthBefore: readable(decision.healthBefore),
    healthExpected: readable(decision.healthAfter),
    reachesTarget: decision.reachesTarget,
    ...(decision.missing.length > 0 ? { missingToRepay: decision.missing.map(inTokens) } : {}),
    requests: decision.requests.map((r) => ({ ...r, amount: r.amount.toString() })),
    ...(outcome ? summary(outcome) : { status: decision.requests.length > 0 ? "dry_run" : "nothing_to_send" }),
    ...(ahead.length > 0 ? { warnings: ahead } : {}),
  });
  if (outcome) return isSent(outcome);
  const isHelpless = decision.requests.length === 0 && decision.reason !== "healthy" && decision.reason !== "no_debt";
  return !isHelpless && !isRuleOver(snapshot);
}

function summary(outcome: Outcome): Record<string, unknown> {
  if (!isSent(outcome)) return { ...outcome };
  const { status, hash, ledger } = outcome;
  return { status, hash, sentInLedger: ledger };
}

function print(line: Record<string, unknown>): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), ...line }));
}

/** 12.5 USDC is {"token": "C…", "amount": "12.5000000"}. */
function inTokens({ asset, decimals, amount }: Amount): Record<string, string> {
  const digits = amount.toString().padStart(decimals + 1, "0");
  const at = digits.length - decimals;
  return { token: asset, amount: decimals > 0 ? `${digits.slice(0, at)}.${digits.slice(at)}` : digits };
}

function readable(health: bigint | null): number | null {
  return health === null ? null : Number(health) / Number(SCALE);
}

function settings(): Settings {
  try {
    const found = readSettings(process.env);
    if (found.passphrase === Networks.PUBLIC && !isDryRun) {
      throw new Error("BlendWarden is unaudited. On mainnet it only runs with --dry-run.");
    }
    return found;
  } catch (error) {
    console.error(`${messageOf(error)}\nSee .env.example. For a test loan with all settings, use: npm run try`);
    process.exit(1);
  }
}
