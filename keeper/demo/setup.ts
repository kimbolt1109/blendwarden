/** Gives the bot a loan to watch: a new test loan, or the loan of an account that already exists. */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { readContract } from "../src/chain.ts";
import type { Network } from "../src/network.ts";
import { SCALE, type Thresholds } from "../src/plan.ts";
import { u32 } from "../src/scval.ts";
import { type Environment, USUAL_THRESHOLDS, required, wholeNumber, writeSettings } from "../src/settings.ts";
import { type RunStep, type TokenLimit, demoLimits, installGuard, openLoan, ownerOf } from "./loan.ts";
import type { Report } from "./report.ts";
import { type Signing, Testnet } from "./testnet.ts";

type Say = (line: string) => void;

/** A new test loan has a health of about 1.22, so with these the bot acts at once. */
const EAGER: Thresholds = { trigger: (SCALE * 125n) / 100n, target: (SCALE * 135n) / 100n };
const MARK = "# Written by npm run try. The next run replaces this file.";

/** Opens a loan on the demo's pool with new keys. Returns the bot's settings. */
export async function openTrial(network: Network, { contracts, wasmSha256 }: Pick<Report, "contracts" | "wasmSha256">, say: Say): Promise<string> {
  const step = stepsOf(network, say);
  const [owner, bot] = [Keypair.random(), Keypair.random()];
  await step("New owner key funded with test XLM", (net) => net.fund(owner.publicKey()));
  await step("New bot key funded with test XLM", (net) => net.fund(bot.publicKey()));
  const account = await openLoan(step, { owner, contracts, accountCode: wasmSha256.warden_account! });
  const setup = { owner: ownerOf(account, owner), bot: bot.publicKey(), ...contracts };
  const ruleId = await installGuard(step, setup, demoLimits(contracts));
  const target = { pool: contracts.pool, account, guard: contracts.blendGuard, ruleId };
  return writeSettings({ rpcUrl: network.url, target, keeper: bot, thresholds: EAGER });
}

/** Adds a new bot key to a smart account that already exists. Returns the bot's settings. */
export async function guardAccount(network: Network, env: Environment, say: Say): Promise<string> {
  await onlyTestnet(network);
  const [pool, guard] = [contractId(env, "POOL_ID"), contractId(env, "GUARD_ID")];
  const owner = readOwner(env);
  const { account } = owner;
  const limits = await readLimits(network, env);

  const step = stepsOf(network, say);
  const bot = Keypair.random();
  await step("New bot key funded with test XLM", (net) => net.fund(bot.publicKey()));
  const ruleId = await installGuard(step, { owner, bot: bot.publicKey(), pool, blendGuard: guard }, limits);
  return writeSettings({ rpcUrl: network.url, target: { pool, account, guard, ruleId }, keeper: bot, thresholds: USUAL_THRESHOLDS });
}

/** Takes a bot's rule off a smart account. From then on its key can do nothing there. */
export async function removeGuard(network: Network, env: Environment, say: Say): Promise<void> {
  await onlyTestnet(network);
  const owner = readOwner(env);
  const id = wholeNumber("RULE_ID", required(env, "RULE_ID"), 0);
  if (id === owner.ruleId) throw new Error(`Rule ${id} is the rule that you sign under. Without it you could lose the account.`);
  const { name } = (await readContract(network, owner.account, "get_context_rule", [u32(id)])) as { name: string };
  const call = { contract: owner.account, functionName: "remove_context_rule", args: [u32(id)] };
  await new Testnet(network).invokeAs(owner, call);
  say(`Rule ${id}, "${name}", is gone. Its key can do nothing on this account any more.`);
}

async function onlyTestnet(network: Network): Promise<void> {
  const { passphrase } = await network.server.getNetwork();
  if (passphrase !== Networks.TESTNET) throw new Error("This only works on Stellar's test network. BlendWarden is unaudited.");
}

function readOwner(env: Environment): Signing {
  const signer = Keypair.fromSecret(required(env, "OWNER_SECRET"));
  return { account: contractId(env, "ACCOUNT_ID"), ruleId: Number(env.OWNER_RULE_ID ?? 0), signer };
}

/** Stops if somebody else wrote this settings file. */
export function checkEnvFile(file: string): void {
  if (existsSync(file) && !readFileSync(file, "utf8").startsWith(MARK)) {
    throw new Error(`${file} exists, and this script did not write it. Move it away first.`);
  }
}

export function writeEnvFile(file: string, settings: string): void {
  checkEnvFile(file);
  writeFileSync(file, `${MARK}\n${settings}`, { mode: 0o600 });
}

const stepsOf = (network: Network, say: Say): RunStep => async (what, work) => {
  const result = await work(new Testnet(network));
  say(`  ${what}`);
  return result;
};

/** Reads REPAY and COLLATERAL, which look like "<token contract>:300,<token contract>:25.5". */
async function readLimits(network: Network, env: Environment): Promise<TokenLimit[]> {
  const limits = new Map<string, TokenLimit>();
  for (const job of ["repay", "collateral"] as const) {
    const name = job.toUpperCase();
    for (const part of env[name]?.split(",") ?? []) {
      const [token = "", amount = ""] = part.trim().split(":");
      if (!StrKey.isValidContract(token)) throw new Error(`${name} must look like <token contract>:<amount>, not "${part}".`);
      const [symbol, decimals] = await Promise.all(["symbol", "decimals"].map((method) => readContract(network, token, method)));
      const known = limits.get(token) ?? { token, symbol: String(symbol) };
      limits.set(token, { ...known, [job]: toUnits(amount, decimals as number) });
    }
  }
  if (limits.size === 0) throw new Error("Set REPAY or COLLATERAL, so that the bot may do something.");
  return [...limits.values()];
}

/** "25.5" with 7 decimals is 255000000. */
function toUnits(amount: string, decimals: number): bigint {
  const [, whole, fraction = ""] = /^(\d+)(?:\.(\d+))?$/.exec(amount) ?? [];
  if (!whole || fraction.length > decimals) throw new Error(`"${amount}" is not an amount with at most ${decimals} decimals.`);
  const units = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (units === 0n) throw new Error("A limit must be above 0.");
  return units;
}

function contractId(env: Environment, name: string): string {
  const id = required(env, name);
  if (!StrKey.isValidContract(id)) throw new Error(`${name} must be a contract address, which starts with C.`);
  return id;
}
