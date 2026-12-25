/** Runs the whole demo against the stand-in, then does with its pool what an owner and a judge would do. */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { parseEnv } from "node:util";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { ONE } from "../demo/attempts.ts";
import { type Check, checkCode, checkSteps, checkTheft } from "../demo/checks.ts";
import { readSums } from "../demo/files.ts";
import { type RunStep, addPlainRule, openLoan, ownerOf } from "../demo/loan.ts";
import { Progress } from "../demo/progress.ts";
import type { Report } from "../demo/report.ts";
import { runDemo } from "../demo/scenario.ts";
import { checkEnvFile, guardAccount, openTrial, removeGuard, writeEnvFile } from "../demo/setup.ts";
import { Testnet } from "../demo/testnet.ts";
import { Chain } from "../src/chain.ts";
import { Network } from "../src/network.ts";
import { REQUEST, type Thresholds, oneUnitBack, plan } from "../src/plan.ts";
import { type Settings, readSettings } from "../src/settings.ts";
import { connect, passTime } from "./stand-in/clock.ts";
import { Ledger } from "./stand-in/ledger.ts";
import { StandIn } from "./stand-in/server.ts";

const SECRET_KEY = /S[A-Z2-7]{55}/;
const folder = mkdtempSync(join(tmpdir(), "blendwarden-"));
let standIn: StandIn;
let report: Report;
const said: string[] = [];
let progressFile: string;

before(async () => {
  standIn = await StandIn.start(new Ledger(2_000));
  const file = join(folder, "progress.jsonl");
  report = await runDemo(connect(standIn), new Progress(file), (line) => said.push(line));
  progressFile = readFileSync(file, "utf8");
});
beforeEach(() => standIn.breakWith(() => undefined));
after(() => {
  standIn.stop();
  rmSync(folder, { recursive: true });
});

test("every call fits the interfaces inside the WASM files", () => {
  assert.deepEqual(standIn.ledger.mismatches, []);
});

test("every attack is stopped for the expected reason, one of them on the ledger", () => {
  assert.deepEqual(report.steps.map(({ id, outcome, code }) => [id, outcome, code]), [
    ["A0", "sent", undefined],
    ["A1", "failed", 4206],
    ["borrow", "refused", 4206],
    ["weaken", "refused", 4209],
    ["transfer", "refused", 3002],
    ["push", "refused", 4210],
    ["unchecked", "refused", 4214],
    ["limit", "refused", 4211],
    ["fall", "sent", undefined],
    ["P1", "sent", undefined],
    ["crash", "sent", undefined],
    ["small", "refused", 1205],
    ["L1", "sent", undefined],
    ["P2", "sent", undefined],
  ]);
  for (const { outcome, hash } of report.steps) assert.equal(hash !== undefined, outcome !== "refused");
  const whoRefused = report.steps.filter(({ part }) => part === "attempt").map(({ id, error }) => [id, error!.split(":")[0]]);
  assert.deepEqual(whoRefused, [["borrow", "BlendWarden"], ["weaken", "BlendWarden"], ["transfer", "The account"], ["push", "BlendWarden"], ["unchecked", "BlendWarden"], ["limit", "BlendWarden"]]);
});

test("the bot rescues both loans", () => {
  const [first, second] = ["P1", "P2"].map((step) => report.steps.find(({ id }) => id === step)!.what);
  assert.match(first!, /^The bot repaid 111\.\d+ USDC\. Health went from 1\.002 to 1\.25\d\.$/);
  assert.match(second!, /^The bot repaid \d+(\.\d+)? USDC.* and cancelled the liquidation\. Health went from 0\.967 to 1\.2[45]\d\.$/);
  assert.deepEqual(report.steps.filter(({ id }) => ["fall", "crash"].includes(id)).map(({ what }) => what), [
    "The XLM price falls from $0.120 to $0.105.",
    "The price falls to $0.095. Now anyone may start to liquidate the second loan.",
  ]);
});

test("the demo says each finished step, so that nobody takes the long setup for a standstill", () => {
  const setup = said.slice(0, said.findIndex((line) => line.includes("A thief has")));
  for (const what of ["Fund admin", "Upload pool", "Back the pool", "Loan 2: Bot key added with BlendWarden"]) assert.ok(setup.includes(`  ${what}`), what);
});

test("the report and the output hold no secret key", () => {
  assert.match(progressFile, SECRET_KEY, "the pattern has to find the keys that are there");
  assert.doesNotMatch(JSON.stringify(report), SECRET_KEY);
  assert.doesNotMatch(said.join("\n"), SECRET_KEY);
});

const verify = async (changed: Partial<Report> = {}, sums = readSums()): Promise<Check[]> => {
  const found = { ...report, ...changed };
  const checks = [checkSteps(found, standIn.url, connect(standIn)), checkTheft(found, standIn.url, connect(standIn)), checkCode(found, sums, connect(standIn))];
  return (await Promise.all(checks)).flat();
};
const problems = (checks: Check[]) => checks.flatMap(({ problem }) => problem ?? []);
const withStep = (id: string, change: object) => ({ steps: report.steps.map((step) => (step.id === id ? { ...step, ...change } : step)) });

test("verify finds everything as recorded", async () => {
  const checks = await verify();
  assert.deepEqual(problems(checks), []);
  assert.deepEqual(checks.filter(({ unknown }) => unknown), []);
  assert.equal(checks.length, 7 + 2 + 10);
  assert.ok(checks.some(({ what }) => what === "A1 was stopped with this reason: BlendWarden: the money would leave the account (4206)"));
});

test("verify says so when the node has forgotten why the theft failed", async () => {
  standIn.givesReasons = false;
  const checks = await verify();
  standIn.givesReasons = true;
  assert.deepEqual(problems(checks), []);
  assert.deepEqual(checks.flatMap(({ unknown }) => unknown ?? []), ["this node does not say why. Nodes forget the reason after about a week"]);
});

test("verify notices a wrong record", async () => {
  const { landed } = standIn.ledger;
  const [theft, failure, rescue] = ["A0", "A1", "P1"].map((id) => report.steps.find((step) => step.id === id)!.hash!) as [string, string, string];
  assert.deepEqual(problems(await verify(withStep("A1", { hash: theft }))), ["it went through, and must not have"]);
  assert.deepEqual(problems(await verify(withStep("A1", { code: 4209 }))), ["the ledger says: BlendWarden: the money would leave the account (4206)"]);
  // Another call that failed for the same reason does not prove anything about the theft.
  landed.set("f".repeat(64), { ...landed.get(rescue)!, failure: landed.get(failure)!.failure });
  assert.deepEqual(problems(await verify(withStep("A1", { hash: "f".repeat(64) }))), ["it is another call"]);
  landed.set("e".repeat(64), { ...landed.get(failure)!, ranOut: true });
  assert.deepEqual(problems(await verify(withStep("A1", { hash: "e".repeat(64) }))), ["it failed, but not in the contract call"]);
  assert.deepEqual(problems(await verify({ steps: report.steps.filter(({ id }) => id !== "A1") })), ["step A0 or A1 is missing"]);
  assert.deepEqual(problems(await verify(withStep("P1", { hash: failure }))), ["it failed"]);
  assert.deepEqual(problems(await verify(withStep("P1", { hash: "0".repeat(64) }))), ["the ledger has no such transaction"]);
  const otherGuard = { ...report.contracts, blendGuard: report.contracts.oracle };
  assert.deepEqual(problems(await verify({ contracts: otherGuard })), [`its code has the hash ${report.wasmSha256.demo_oracle}`]);
  assert.deepEqual(problems(await verify({ contracts: { ...report.contracts, usdc: report.contracts.oracle } })), ["it is something else"]);
  assert.equal(problems(await verify({}, { ...readSums(), warden_account: "0" })).length, 2);
});

test("verify does not mistake silence for a wrong record", async () => {
  standIn.breakWith((method, nth) => (method === "transactions" && nth <= 6 ? "unreached" : undefined));
  assert.deepEqual(problems(await verify()), []);
  standIn.breakWith((method) => (method === "transactions" ? "unreached" : undefined));
  const found = problems(await verify());
  assert.equal(found.length, 7 + 1);
  for (const problem of found) assert.match(problem, /^no answer from 127\.0\.0\.1/);
});

const chainOf = ({ target, keeper }: Settings, network = connect(standIn)) => new Chain(network, target, keeper);
const poolCalls = () => standIn.ledger.applied.filter((call) => call === "pool.submit_with_allowance").length;
const healthOf = async (settings: Settings) => Number(plan(await chainOf(settings).snapshot(), settings.thresholds).healthBefore) / 1e7;

test("npm run try: the bot finds work at once and does it", async () => {
  const lines: string[] = [];
  const text = await openTrial(connect(standIn), report, (line) => lines.push(line));
  assert.doesNotMatch(lines.join("\n"), SECRET_KEY);
  const settings = readSettings(parseEnv(text));
  const chain = chainOf(settings);
  const decision = plan(await chain.snapshot(), settings.thresholds);
  assert.equal(decision.reason, "repay");
  assert.deepEqual(decision.requests.map((r) => r.request_type), [REQUEST.repay, REQUEST.withdrawCollateral]);
  assert.equal((await chain.submit(decision.requests)).status, "sent");
  assert.ok((await healthOf(settings)) >= 1.35);
});

test("a bot that starts again while its call is still on the way does not repay twice", async () => {
  const settings = readSettings(parseEnv(await openTrial(connect(standIn), report, () => {})));
  const rounds: [secondsUntilTheNewBotSends: number, thresholds: Thresholds][] = [
    [5, { trigger: 12_500_000n, target: 13_500_000n }],
    [0, { trigger: 14_000_000n, target: 15_000_000n }],
  ];
  for (const [seconds, thresholds] of rounds) {
    const before = poolCalls();
    const stopped = Promise.withResolvers<void>();
    const dying = new Network(standIn.url, Networks.TESTNET, () => (stopped.resolve(), new Promise<never>(() => {})));
    const first = chainOf(settings, dying);
    void first.submit(plan(await first.snapshot(), thresholds).requests);
    await stopped.promise;

    const second = chainOf(settings);
    const { requests } = plan(await second.snapshot(), thresholds);
    assert.equal(requests.length, 2, "the new bot does not see the first call yet");
    passTime(seconds);
    const outcome = await second.submit(requests);
    assert.equal(outcome.status === "trouble" && outcome.fate, "dropped");
    assert.equal(poolCalls(), before + 1);
    assert.equal(plan(await second.snapshot(), thresholds).reason, "healthy");
  }
});

test("the bot reads each token's own factors and decimals, and does nothing without a price", async () => {
  const { pool, oracle, xlm } = report.contracts;
  const settings = readSettings(parseEnv(await openTrial(connect(standIn), report, () => {})));
  const [reserves, price] = [`${pool} reserves`, `${oracle} price ${xlm}`];
  const [usualReserves, usualPrice] = [reserves, price].map((key) => standIn.ledger.now.state.get(key));
  const numbers = { c_factor: 7_500_000, l_factor: 8_000_000, decimals: 6 };
  standIn.ledger.edit(reserves, (usualReserves as object[]).map((reserve) => ({ ...reserve, ...numbers })));
  const { collateral, debt } = await chainOf(settings).snapshot();
  standIn.ledger.edit(reserves, usualReserves);
  assert.deepEqual([collateral[0]!.factor, debt[0]!.factor], [7_500_000n, 8_000_000n]);
  assert.deepEqual([collateral[0]!.decimals, debt[0]!.decimals], [6, 6]);

  standIn.ledger.edit(price, 0n);
  await assert.rejects(chainOf(settings).snapshot(), /has no price/);
  standIn.ledger.edit(price, usualPrice);
});

test("the bot sees what the pool can take and pay out, and gives up exactly where Blend would refuse", async () => {
  const { pool, usdc, xlm } = report.contracts;
  const settings = readSettings(parseEnv(await openTrial(connect(standIn), report, () => {})));
  const repayTen = [{ request_type: REQUEST.repay, address: usdc, amount: 10n * ONE }, oneUnitBack(xlm)];
  const look = async () => {
    const snapshot = await chainOf(settings).snapshot();
    return { snapshot, reason: plan(snapshot, settings.thresholds).reason };
  };
  const answer = async () => {
    const outcome = await chainOf(settings).submit(repayTen);
    return outcome.status === "refused" ? outcome.code : outcome.status;
  };
  const withEntry = async (key: string, change: object, work: () => Promise<void>) => {
    const usual = standIn.ledger.now.state.get(`${pool} ${key}`) as object;
    standIn.ledger.edit(`${pool} ${key}`, { ...usual, ...change });
    await work().finally(() => standIn.ledger.edit(`${pool} ${key}`, usual));
  };

  const { snapshot, reason } = await look();
  const { lent } = standIn.ledger.now.state.get(`${pool} total ${xlm}`) as { lent: bigint };
  assert.equal(reason, "repay");
  assert.equal(snapshot.minCollateral, ONE);
  assert.deepEqual([snapshot.collateral[0]!.canWithdraw, snapshot.collateral[0]!.canAdd], [true, 99_990_000n * ONE - lent]);

  await withEntry(`total ${xlm}`, { borrowed: lent }, async () => {
    assert.equal((await look()).reason, "no_free_collateral");
    assert.equal(await answer(), 1207);
  });
  // The loan's 8,000 XLM count for 720 dollars, and the 500 that the bot may add for 45 more.
  await withEntry("setup", { min_collateral: 766n * ONE }, async () => {
    assert.equal((await look()).reason, "loan_too_small");
    assert.equal(await answer(), 1224);
  });
  const reserves = standIn.ledger.now.state.get(`${pool} reserves`) as object[];
  standIn.ledger.edit(`${pool} reserves`, reserves.map((reserve) => ({ ...reserve, enabled: false })));
  assert.equal((await look()).snapshot.collateral[0]!.canAdd, 0n);
  standIn.ledger.edit(`${pool} reserves`, reserves);
  assert.equal(await answer(), "sent");
});

/** A smart account with a loan, made by somebody who has never heard of BlendWarden. */
async function strangersAccount(): Promise<{ owner: Keypair; account: string }> {
  const owner = Keypair.random();
  const step: RunStep = (_, work) => work(new Testnet(connect(standIn)));
  await step("Fund", (net) => net.fund(owner.publicKey()));
  const account = await openLoan(step, { owner, contracts: report.contracts, accountCode: report.wasmSha256.warden_account! });
  return { owner, account };
}

/** Installs the guard with a new key. Returns the number of its rule. */
const newRule = async (env: Record<string, string>): Promise<number> =>
  readSettings(parseEnv(await guardAccount(connect(standIn), env, () => {}))).target.ruleId;

test("npm run install-guard: adds the rule, the limits and the allowances, and never shows the owner's key", async () => {
  const { pool, blendGuard, usdc, xlm } = report.contracts;
  const { owner, account } = await strangersAccount();
  const env = { OWNER_SECRET: owner.secret(), ACCOUNT_ID: account, POOL_ID: pool, GUARD_ID: blendGuard, REPAY: `${usdc}:120,${xlm}:7.5`, COLLATERAL: `${xlm}:500` };
  const lines: string[] = [];
  const text = await guardAccount(connect(standIn), env, (line) => lines.push(line));
  assert.ok(![text, ...lines].join("\n").includes(owner.secret()));
  assert.doesNotMatch(lines.join("\n"), SECRET_KEY);

  const settings = readSettings(parseEnv(text));
  assert.deepEqual(settings.target, { pool, account, guard: blendGuard, ruleId: 1 });
  const { budgets, maxRequests } = await chainOf(settings).snapshot();
  assert.deepEqual(budgets, {
    [usdc]: { balance: 560n * ONE, allowance: 120n * ONE, repayCap: 120n * ONE, collateralCap: 0n },
    [xlm]: { balance: 1_000n * ONE, allowance: 5_075_000_000n, repayCap: 75_000_000n, collateralCap: 500n * ONE },
  });
  assert.equal(maxRequests, 4);
  const repayTen = [{ request_type: REQUEST.repay, address: usdc, amount: 10n * ONE }, oneUnitBack(xlm)];
  assert.equal((await chainOf(settings).submit(repayTen)).status, "sent");
});

test("npm run remove-guard: the bot's key can do nothing any more, and the owner's rule stays", async () => {
  const { pool, blendGuard, usdc, xlm } = report.contracts;
  const { owner, account } = await strangersAccount();
  const env = { OWNER_SECRET: owner.secret(), ACCOUNT_ID: account, POOL_ID: pool, GUARD_ID: blendGuard, REPAY: `${usdc}:120` };
  const settings = readSettings(parseEnv(await guardAccount(connect(standIn), env, () => {})));
  const call = [{ request_type: REQUEST.repay, address: usdc, amount: 10n * ONE }, oneUnitBack(xlm)];
  assert.equal((await chainOf(settings).submit(call)).status, "sent");

  const removal = { OWNER_SECRET: owner.secret(), ACCOUNT_ID: account };
  await assert.rejects(removeGuard(connect(standIn), { ...removal, RULE_ID: "0" }, () => {}), /the rule that you sign under/);
  await assert.rejects(removeGuard(connect(standIn), { ...removal, RULE_ID: "7" }, () => {}), /\(3000\)/);
  const lines: string[] = [];
  await removeGuard(connect(standIn), { ...removal, RULE_ID: "1" }, (line) => lines.push(line));
  assert.deepEqual(lines, ['Rule 1, "BlendWarden", is gone.', "Its key is in no other rule of this account."]);
  assert.doesNotMatch(lines.join(), SECRET_KEY);
  const refused = await chainOf(settings).submit(call);
  assert.equal(refused.status === "refused" && refused.code, 3000);
});

test("npm run remove-guard: names the other rules that still have the same key", async () => {
  const { pool, blendGuard, usdc } = report.contracts;
  const { owner, account } = await strangersAccount();
  const env = { OWNER_SECRET: owner.secret(), ACCOUNT_ID: account, POOL_ID: pool, GUARD_ID: blendGuard, REPAY: `${usdc}:120` };
  await removeGuard(connect(standIn), { ...env, RULE_ID: String(await newRule(env)) }, () => {});
  const settings = readSettings(parseEnv(await guardAccount(connect(standIn), env, () => {})));
  const step: RunStep = (_, work) => work(new Testnet(connect(standIn)));
  const plain = await addPlainRule(step, { owner: ownerOf(account, owner), bot: settings.keeper.publicKey(), pool, blendGuard });
  assert.deepEqual([settings.target.ruleId, plain], [2, 3], "rule 1 is gone, so there is a gap");

  const lines: string[] = [];
  await removeGuard(connect(standIn), { ...env, RULE_ID: "2" }, (line) => lines.push(line));
  assert.match(lines[1]!, /^But its key is still in rule 3, "Plain", and can act there\./);
});

test("npm run remove-guard: does not call the key harmless when it could not look at the other rules", async () => {
  const { pool, blendGuard, usdc } = report.contracts;
  const { owner, account } = await strangersAccount();
  const env = { OWNER_SECRET: owner.secret(), ACCOUNT_ID: account, POOL_ID: pool, GUARD_ID: blendGuard, REPAY: `${usdc}:120` };
  await guardAccount(connect(standIn), env, () => {});
  const lines: string[] = [];
  let isGone = false;
  standIn.breakWith((method) => (isGone && method === "simulateTransaction" ? { error: "no", latestLedger: 1_000_000 } : undefined));
  const look = (line: string) => {
    lines.push(line);
    isGone = true;
  };
  await assert.rejects(removeGuard(connect(standIn), { ...env, RULE_ID: "1" }, look), /could not look at the account's other rules/);
  assert.deepEqual(lines, ['Rule 1, "BlendWarden", is gone.']);
});

test("npm run install-guard: says what is missing or wrong before it changes anything", async () => {
  const { pool, blendGuard, usdc } = report.contracts;
  const good = { OWNER_SECRET: Keypair.random().secret(), ACCOUNT_ID: report.loans[0]!.account, POOL_ID: pool, GUARD_ID: blendGuard, REPAY: `${usdc}:1` };
  const cases: [object, RegExp][] = [
    [{ OWNER_SECRET: undefined }, /OWNER_SECRET is not set/],
    [{ GUARD_ID: "GABC" }, /GUARD_ID must be a contract address/],
    [{ REPAY: "USDC:300" }, /REPAY must look like/],
    [{ REPAY: `${usdc}:0.12345678` }, /at most 7 decimals/],
    [{ REPAY: `${usdc}:0` }, /above 0/],
    [{ REPAY: undefined }, /Set REPAY or COLLATERAL/],
  ];
  const before = standIn.ledger.applied.length;
  for (const [change, message] of cases) {
    await assert.rejects(guardAccount(connect(standIn), { ...good, ...change }, () => {}), message);
  }
  standIn.breakWith((method) => (method === "getNetwork" ? { passphrase: Networks.PUBLIC, protocolVersion: 25 } : undefined));
  await assert.rejects(guardAccount(connect(standIn), good, () => {}), /only works on Stellar's test network/);
  assert.equal(standIn.ledger.applied.length, before);
});

test("npm run install-guard: a key that does not own the account is refused by the account", async () => {
  const { pool, blendGuard, usdc } = report.contracts;
  const stranger = Keypair.random();
  await new Testnet(connect(standIn)).fund(stranger.publicKey());
  const env = { OWNER_SECRET: stranger.secret(), ACCOUNT_ID: report.loans[0]!.account, POOL_ID: pool, GUARD_ID: blendGuard, REPAY: `${usdc}:1` };
  await assert.rejects(guardAccount(connect(standIn), env, () => {}), /\((3002|3016)\)/);
});

test("npm run try replaces only a settings file that it wrote", () => {
  const file = join(folder, ".env");
  checkEnvFile(file);
  writeEnvFile(file, "RULE_ID=1\n");
  writeEnvFile(file, "RULE_ID=2\n");
  assert.equal(parseEnv(readFileSync(file, "utf8")).RULE_ID, "2");
  writeFileSync(file, "RULE_ID=3\n");
  assert.throws(() => writeEnvFile(file, "RULE_ID=4\n"), /did not write it/);
  assert.equal(readFileSync(file, "utf8"), "RULE_ID=3\n");
  assert.ok(existsSync(file));
});
