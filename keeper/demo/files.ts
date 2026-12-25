/** Files that the scripts share, and how a script ends. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { messageOf } from "../src/errors.ts";
import type { Report } from "./report.ts";

const REPORT = new URL("../../deployments/testnet.json", import.meta.url);
const WASM = new URL("../../wasm/", import.meta.url);

export function readReport(): Report {
  if (!existsSync(REPORT)) throw new Error("There is no deployments/testnet.json yet. Run this first: npm run demo");
  return JSON.parse(readFileSync(REPORT, "utf8")) as Report;
}

export function writeReport(report: Report): void {
  mkdirSync(new URL(".", REPORT), { recursive: true });
  writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
}

export const readWasm = (name: string): Uint8Array => readFileSync(new URL(`${name}.wasm`, WASM));

/** What wasm/SHA256SUMS says about each contract file, by its name without ".wasm". */
export function readSums(): Record<string, string> {
  const lines = readFileSync(new URL("SHA256SUMS", WASM), "utf8").matchAll(/^(\w{64}) [ *](\w+)\.wasm$/gm);
  return Object.fromEntries(Array.from(lines, ([, sum, name]) => [name!, sum!]));
}

/** Runs a script. If it stops, it says why in one line and ends with exit code 1. */
export async function run(script: () => Promise<void>, hint = ""): Promise<void> {
  try {
    await script();
  } catch (error) {
    console.error(`\n${messageOf(error)}\n${hint}`);
    process.exitCode = 1;
  }
}
