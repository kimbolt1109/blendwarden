/** Interrupts the demo and disturbs its network. It has to end with the same report and the same transactions. */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { Networks } from "@stellar/stellar-sdk";
import { expectRefusal } from "../demo/attempts.ts";
import { Progress } from "../demo/progress.ts";
import type { Report } from "../demo/report.ts";
import { runDemo } from "../demo/scenario.ts";
import { Network } from "../src/network.ts";
import { connect, passTime } from "./stand-in/clock.ts";
import { Ledger } from "./stand-in/ledger.ts";
import { type Mishap, StandIn } from "./stand-in/server.ts";

const folder = mkdtempSync(join(tmpdir(), "blendwarden-"));
const file = join(folder, "progress.jsonl");
let standIn: StandIn;
/** What an undisturbed run puts on the ledger, and what it reports. */
let usual: { applied: string[]; steps: string };
/** The ledger and the progress file at the moment when the undisturbed run said a line. */
const moments: { line: string; ledger: Ledger; progress: string }[] = [];

const run = (network = connect(standIn), say = (_line: string): void => {}): Promise<Report> => runDemo(network, new Progress(file), say);
/** The steps without their transaction hashes, which differ every time. */
const outline = ({ steps }: Report) => JSON.stringify(steps.map(({ hash, ...step }) => ({ ...step, isOnLedger: hash !== undefined })), null, 1);

beforeEach(async () => void (standIn = await StandIn.start(new Ledger(2_000))));
afterEach(() => {
  standIn.stop();
  rmSync(file, { force: true });
});
before(async () => {
  standIn = await StandIn.start(new Ledger(2_000));
  const remember = (line: string) => moments.push({ line, ledger: standIn.ledger.copy(), progress: readFileSync(file, "utf8") });
  const report = await run(connect(standIn), remember);
  usual = { applied: standIn.ledger.applied, steps: outline(report) };
  standIn.stop();
  rmSync(file);
});
after(() => rmSync(folder, { recursive: true }));

/** Goes back to the moment when the undisturbed run said this line. */
async function continueFrom(line: RegExp): Promise<void> {
  const { ledger, progress } = moments.find((moment) => line.test(moment.line))!;
  standIn.stop();
  standIn = await StandIn.start(ledger.copy());
  writeFileSync(file, progress);
  // The clock went on since that moment. A network would have closed a ledger by now.
  passTime(2);
}

const sameAsUsual = (report: Report) => {
  assert.deepEqual(standIn.ledger.applied, usual.applied);
  assert.equal(outline(report), usual.steps);
};

/** A client that dies at its second transaction. The first one is the leftover of the life before. */
async function liveBriefly(mishap: Mishap): Promise<Report | void> {
  let isDead = false;
  const death = Promise.withResolvers<void>();
  const network = new Network(standIn.url, Networks.TESTNET, async () => {
    if (!isDead) return passTime(2);
    death.resolve();
    return new Promise<never>(() => {});
  });
  standIn.breakWith((method, nth) => {
    isDead ||= method === "sendTransaction" && nth === 2;
    return isDead ? mishap : undefined;
  });
  return Promise.race([run(network), death.promise]);
}

test("cut off at every transaction, before and after the network took it, for a moment and for five minutes", async () => {
  let report: Report | void = undefined;
  let cuts = 0;
  for (; !report; cuts++) {
    assert.ok(cuts < 200, "the demo does not get ahead");
    report = await liveBriefly(cuts % 2 === 0 ? "unreached" : "unanswered");
    // By then, a transaction that has not landed never will.
    if (cuts % 4 >= 2) passTime(300);
  }
  sameAsUsual(report);
  assert.ok(cuts > 50, `only ${cuts} cuts`);
});

test("one request in six goes wrong", async () => {
  await continueFrom(/^Opening two loans/);
  let seed = 2026;
  const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
  const tryLater = { status: "TRY_AGAIN_LATER", hash: "", latestLedger: 1 };
  let faults = 0;
  standIn.breakWith((method) => {
    if (next(6) > 0) return undefined;
    faults++;
    return method === "sendTransaction" && next(2) === 0 ? tryLater : (["unreached", "unanswered", "behind"] as const)[next(3)];
  });
  sameAsUsual(await run());
  assert.ok(faults > 30, `only ${faults} faults`);
});

/** From the moment the theft under BlendWarden's rule has failed on the ledger. */
const breakAttacks = (mishap: Mishap) =>
  standIn.breakWith((method) => {
    const hasBegun = [...standIn.ledger.landed.values()].some(({ failure }) => failure);
    return hasBegun && method === "simulateTransaction" ? mishap : undefined;
  });
const attacksOnFile = () => readFileSync(file, "utf8").match(/"step":"Attack /g)?.length ?? 0;

test("no answer to an attack is not a refusal: the demo stops and continues later", async () => {
  await continueFrom(/A thief has/);
  breakAttacks("unreached");
  await assert.rejects(run(), /No clear answer to "Borrow 10 USDC more and send it to the thief"/);
  assert.equal(attacksOnFile(), 0);
  standIn.breakWith(() => undefined);
  sameAsUsual(await run());
  assert.equal(attacksOnFile(), 7);
});

test("an attack that is refused for another reason stops the demo", async () => {
  await continueFrom(/A thief has/);
  breakAttacks({ latestLedger: 1_000_000, error: "HostError: Error(Contract, #1206)", events: [] });
  await assert.rejects(run(), /refused for another reason\. Expected BlendWarden: .*\(4206\), got Blend: .*\(1206\)/);
  assert.equal(attacksOnFile(), 0);
});

test("only the expected code counts as a refusal", () => {
  const refused = { status: "refused", code: 4206, error: "text" } as const;
  assert.deepEqual(expectRefusal("theft", 4206, refused), { code: 4206, error: "text" });
  assert.throws(() => expectRefusal("theft", 4209, refused), /another reason/);
  assert.throws(() => expectRefusal("theft", 4206, { status: "trouble", error: "fetch failed" }), /No clear answer/);
  assert.throws(() => expectRefusal("theft", 4206, { status: "passes" } as never), /let this through/);
});

test("a node that keeps the reason to itself: the failed theft is recorded without a code", async () => {
  await continueFrom(/A thief has/);
  standIn.givesReasons = false;
  const theft = (await run()).steps.find(({ id }) => id === "A1")!;
  assert.equal(theft.outcome, "failed");
  assert.equal(theft.code, undefined);
  assert.match(theft.error!, /does not say why/);
});

test("a slow clock stops the demo before it sends anything", async () => {
  standIn.breakWith((method) => (method === "getTransaction" ? { status: "NOT_FOUND", latestLedger: 5, latestLedgerCloseTime: String(Date.now() / 1000 + 600) } : undefined));
  await assert.rejects(run(), /This computer's clock is 10 minutes slow/);
  assert.deepEqual(standIn.ledger.applied, []);
});

test("a run cannot be continued with other contract files", async () => {
  await continueFrom(/^Opening two loans/);
  writeFileSync(file, readFileSync(file, "utf8").replace(/"pool":"[0-9a-f]{64}"/, '"pool":"0"'));
  await assert.rejects(run(), /files in wasm\/ have changed/);
});
