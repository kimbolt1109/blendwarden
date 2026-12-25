/** The bot's settings, under the names they have in .env. */

import { Keypair, Networks } from "@stellar/stellar-sdk";
import type { Target } from "./chain.ts";
import { SCALE, type Thresholds, checkThresholds } from "./plan.ts";

export const TESTNET_RPC = "https://soroban-testnet.stellar.org";
export const USUAL_THRESHOLDS: Thresholds = { trigger: (SCALE * 11n) / 10n, target: (SCALE * 5n) / 4n };

export interface Settings {
  rpcUrl: string;
  passphrase: string;
  target: Target;
  keeper: Keypair;
  thresholds: Thresholds;
  intervalMs: number;
}

export type Environment = Record<string, string | undefined>;

export function readSettings(env: Environment): Settings {
  const network = env.NETWORK ?? "testnet";
  if (network !== "testnet" && network !== "mainnet") throw new Error("NETWORK must be testnet or mainnet.");
  const thresholds = {
    trigger: factor(env, "HF_TRIGGER") ?? USUAL_THRESHOLDS.trigger,
    target: factor(env, "HF_TARGET") ?? USUAL_THRESHOLDS.target,
  };
  checkThresholds(thresholds);
  return {
    rpcUrl: address(env.RPC_URL || TESTNET_RPC),
    passphrase: network === "mainnet" ? Networks.PUBLIC : Networks.TESTNET,
    target: {
      pool: required(env, "POOL_ID"),
      account: required(env, "ACCOUNT_ID"),
      guard: required(env, "GUARD_ID"),
      ruleId: wholeNumber("RULE_ID", required(env, "RULE_ID"), 0),
    },
    keeper: Keypair.fromSecret(required(env, "KEEPER_SECRET")),
    thresholds,
    intervalMs: wholeNumber("INTERVAL_SECONDS", env.INTERVAL_SECONDS || "5", 1) * 1000,
  };
}

/** Settings for the test network, as the text of a .env file. */
export function writeSettings({ rpcUrl, target, keeper, thresholds }: Omit<Settings, "passphrase" | "intervalMs">): string {
  const values = {
    NETWORK: "testnet",
    RPC_URL: rpcUrl,
    POOL_ID: target.pool,
    ACCOUNT_ID: target.account,
    GUARD_ID: target.guard,
    RULE_ID: target.ruleId,
    KEEPER_SECRET: keeper.secret(),
    HF_TRIGGER: Number(thresholds.trigger) / Number(SCALE),
    HF_TARGET: Number(thresholds.target) / Number(SCALE),
  };
  return Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join("");
}

export function required(env: Environment, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set.`);
  return value;
}

export function wholeNumber(name: string, value: string, least: number): number {
  if (!/^\d{1,9}$/.test(value) || Number(value) < least) throw new Error(`${name} must be a whole number from ${least}.`);
  return Number(value);
}

function address(url: string): string {
  if (!/^https?:\/\/\w/.test(url)) throw new Error("RPC_URL must be an address that starts with https://.");
  return url;
}

function factor(env: Environment, name: string): bigint | undefined {
  if (!env[name]) return undefined;
  const value = Number(env[name]);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number.`);
  return BigInt(Math.round(value * Number(SCALE)));
}
