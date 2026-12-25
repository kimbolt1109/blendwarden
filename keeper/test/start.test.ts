/** Starts the bot as a program of its own, as "npm start" does, against the stand-in with a real clock. */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { Networks } from "@stellar/stellar-sdk";
import { deployPool, makeKeys, uploadCode } from "../demo/deploy.ts";
import type { RunStep } from "../demo/loan.ts";
import type { Contracts } from "../demo/report.ts";
import { openTrial } from "../demo/setup.ts";
import { Testnet } from "../demo/testnet.ts";
import { Network } from "../src/network.ts";
import { REQUEST } from "../src/plan.ts";
import { TESTNET_RPC, readSettings } from "../src/settings.ts";
import { Ledger } from "./stand-in/ledger.ts";
import { StandIn } from "./stand-in/server.ts";

const KEEPER = fileURLToPath(new URL("..", import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "blendwarden-"));
const envFile = join(folder, ".env");
let standIn: StandIn;
let contracts: Contracts;
let secret: string;

before(async () => {
  standIn = await StandIn.start(new Ledger(50));
  const network = new Network(standIn.url, Networks.TESTNET, () => sleep(20));
  const step: RunStep = (_, work) => work(new Testnet(network));
  const { admin, issuer } = await makeKeys(step, ["admin", "issuer"]);
  const code = await uploadCode(step, admin);
  contracts = await deployPool(step, { admin, issuer, code });
  const settings = await openTrial(network, { contracts, wasmSha256: code }, () => {});
  secret = /^KEEPER_SECRET=(\w+)$/m.exec(settings)![1]!;
  writeFileSync(envFile, settings);
});
after(() => {
  standIn.stop();
  rmSync(folder, { recursive: true });
});

/** One line of the bot's output, as far as these tests look at it. */
interface Line {
  decision: string;
  status: string;
  error: string;
  healthBefore: number;
  healthExpected: number;
  requests: { request_type: number }[];
  missingToRepay: { token: string; amount: string }[];
  warnings?: string[];
}

/** What the program printed, and its exit code. */
async function start(flags: string[], file = envFile): Promise<{ lines: Line[]; errors: string; code: number }> {
  const { SystemRoot = "" } = process.env;
  const program = spawn(process.execPath, [`--env-file-if-exists=${file}`, "src/main.ts", ...flags], { cwd: KEEPER, env: { SystemRoot } });
  const ended = new Promise<number>((done) => program.on("close", done));
  const [output, errors, code] = await Promise.all([text(program.stdout), text(program.stderr), ended]);
  assert.ok(!`${output}${errors}`.includes(secret), "the bot printed its key");
  return { lines: output.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)), errors, code };
}
const poolCalls = () => standIn.ledger.applied.filter((call) => call === "pool.submit_with_allowance").length;

test("npm start -- --once --dry-run: decides and sends nothing", async () => {
  const before = poolCalls();
  const { lines, code } = await start(["--once", "--dry-run"]);
  assert.equal(code, 0);
  assert.deepEqual(lines.map(({ decision, status }) => [decision, status]), [["repay", "dry_run"]]);
  assert.equal(poolCalls(), before);
});

test("npm start -- --once: repays once, and has nothing to do the next time", async () => {
  const before = poolCalls();
  const { lines, code } = await start(["--once"]);
  assert.equal(code, 0);
  const { status, decision, healthBefore, healthExpected, requests } = lines[0]!;
  assert.deepEqual([status, decision], ["sent", "repay"]);
  assert.ok(healthBefore < 1.25 && healthExpected >= 1.35);
  assert.deepEqual(requests.map((r) => r.request_type), [REQUEST.repay, REQUEST.withdrawCollateral]);
  assert.equal(poolCalls(), before + 1);

  const again = await start(["--once"]);
  assert.equal(again.code, 0);
  assert.deepEqual([again.lines[0]!.decision, again.lines[0]!.status], ["healthy", "nothing_to_send"]);
  assert.equal(poolCalls(), before + 1);
});

test("npm start: goes on round after round, also after a fault", async () => {
  const price = `${contracts.oracle} price ${contracts.xlm}`;
  const usual = standIn.ledger.now.state.get(price);
  const program = spawn(process.execPath, [`--env-file=${envFile}`, "src/main.ts"], { cwd: KEEPER, env: { INTERVAL_SECONDS: "1" } });
  const seen: string[] = [];
  for await (const line of createInterface(program.stdout)) {
    const { decision } = JSON.parse(line) as Line;
    if (decision !== seen.at(-1)) seen.push(decision);
    if (seen.length === 3) break;
    standIn.ledger.edit(price, seen.length === 1 ? 0n : usual);
  }
  program.kill();
  assert.deepEqual(seen, ["healthy", "error", "healthy"]);
});

test("a bot whose node stands still, or whose clock is slow, says so and does not call the loan healthy", async () => {
  const { sequence: latestLedger, closeTime } = standIn.ledger.now;
  for (const [seconds, words] of [[-600, /gets no new ledgers/], [600, /clock is 10 minutes slow/]] as const) {
    const times = { latestLedgerCloseTime: String(closeTime + seconds), oldestLedgerCloseTime: "0" };
    standIn.breakWith((method) => (method === "getTransaction" ? { status: "NOT_FOUND", latestLedger, oldestLedger: 1, ...times } : undefined));
    const { lines, code } = await start(["--once"]);
    standIn.breakWith(() => undefined);
    assert.equal(code, 1);
    assert.deepEqual(lines.map(({ decision, error }) => [decision, words.test(error)]), [["error", true]]);
  }
});

test("in a crash that its limits cannot make good, the bot sends nothing and says what is missing", async () => {
  const before = poolCalls();
  standIn.ledger.edit(`${contracts.oracle} price ${contracts.xlm}`, 400_000n);
  const { lines, code } = await start(["--once"]);
  assert.equal(code, 1, "whoever watches the exit code has to notice");
  assert.deepEqual([lines[0]!.decision, lines[0]!.status], ["budget_too_small", "nothing_to_send"]);
  const [missing] = lines[0]!.missingToRepay;
  assert.equal(missing!.token, contracts.usdc);
  assert.match(missing!.amount, /^\d+\.\d{7}$/);
  assert.equal(poolCalls(), before);
});

test("a bot whose rule has ended does not pass for one that watches a healthy loan", async () => {
  const { ACCOUNT_ID: account, RULE_ID: id } = parseEnv(readFileSync(envFile, "utf8"));
  const price = `${contracts.oracle} price ${contracts.xlm}`;
  const rule = `${account} rule ${id}`;
  const usual = standIn.ledger.now.state.get(rule) as object;
  standIn.ledger.edit(price, 1_200_000n);
  for (const [ledgersLeft, code, words] of [[50_000, 0, /ends in about 2 days/], [-1, 1, /has ended/]] as const) {
    standIn.ledger.edit(rule, { ...usual, valid_until: standIn.ledger.now.sequence + ledgersLeft });
    const run = await start(["--once"]);
    assert.deepEqual([run.lines[0]!.decision, run.code], ["healthy", code]);
    assert.match(run.lines[0]!.warnings!.join(), words);
  }
  standIn.ledger.edit(rule, usual);
});

test("without its settings, the bot says what is missing", async () => {
  const { lines, errors, code } = await start(["--once"], join(folder, "no-such-file"));
  assert.equal(code, 1);
  assert.deepEqual(lines, []);
  assert.match(errors, /POOL_ID is not set[^]*npm run try/);
});

test("a typing mistake in the settings stops the bot before it starts", async () => {
  const good = { POOL_ID: "C", ACCOUNT_ID: "C", GUARD_ID: "C", RULE_ID: "1", KEEPER_SECRET: secret };
  assert.equal(readSettings({ ...good, RPC_URL: "", INTERVAL_SECONDS: "" }).rpcUrl, TESTNET_RPC);
  for (const [name, value] of Object.entries({ RULE_ID: "one", INTERVAL_SECONDS: "5s", RPC_URL: "soroban-testnet.stellar.org", HF_TRIGGER: "1,10" })) {
    assert.throws(() => readSettings({ ...good, [name]: value }), new RegExp(`^Error: ${name} must be `));
  }
  assert.throws(() => readSettings({ ...good, INTERVAL_SECONDS: "0" }), /^Error: INTERVAL_SECONDS must be /);
});

test("on mainnet, the bot only decides", async () => {
  const file = join(folder, "mainnet.env");
  writeFileSync(file, `NETWORK=mainnet\nPOOL_ID=C\nACCOUNT_ID=C\nGUARD_ID=C\nRULE_ID=1\nKEEPER_SECRET=${secret}\n`);
  const { errors, code } = await start(["--once"], file);
  assert.equal(code, 1);
  assert.match(errors, /On mainnet it only runs with --dry-run/);
});
