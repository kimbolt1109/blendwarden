/** What the sending code says and does when the network misbehaves. Runs against the stand-in, never against a real network. */

import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Asset, Keypair, Networks, Operation, xdr } from "@stellar/stellar-sdk";
import { Testnet } from "../demo/testnet.ts";
import { type Outbox, type Outcome, isOpen, send, settle } from "../src/send.ts";
import { address, i128 } from "../src/scval.ts";
import { connect, passTime } from "./stand-in/clock.ts";
import { type Mishap, StandIn } from "./stand-in/server.ts";

const XLM = Asset.native().contractId(Networks.TESTNET);
const payer = Keypair.random();
const receiver = Keypair.random();
let standIn: StandIn;

before(async () => {
  standIn = await StandIn.start();
  for (const key of [payer, receiver]) standIn.ledger.fund(key.publicKey());
  passTime(5);
});
beforeEach(() => {
  standIn.breakWith(() => undefined);
  standIn.givesReasons = true;
  standIn.ledger.applied.length = 0;
});
after(() => standIn.stop());

const transfer = (amount = 1n) =>
  Operation.invokeContractFunction({
    contract: XLM,
    function: "transfer",
    args: [address(payer.publicKey()), address(receiver.publicKey()), i128(amount)],
  });
const pay = (outbox: Outbox = {}, amount?: bigint): Promise<Outcome> => send(connect(standIn), payer, transfer(amount), outbox);
/** The way the scripts send: they may build a second transaction. */
const payByScript = (outbox: Outbox = {}) => new Testnet(connect(standIn), outbox).send(payer, () => transfer(), "transfer");
const landedOnce = () => assert.deepEqual(standIn.ledger.applied, ["token.transfer"]);
const nothingLanded = () => assert.deepEqual(standIn.ledger.applied, []);
/** The first requests for one method go wrong. */
const breakFirst = (method: string, mishap: Mishap, times = 1) =>
  standIn.breakWith((asked, nth) => (asked === method && nth <= times ? mishap : undefined));

test("a call that works is sent", async () => {
  const outcome = await pay();
  assert.equal(outcome.status, "sent");
  landedOnce();
});

test("a contract's refusal carries its code, and nothing is sent", async () => {
  const outcome = await pay({}, 1_000_000n * 10_000_000n);
  assert.deepEqual(outcome, { status: "refused", code: 10, error: "The token: the account does not hold that much (10)" });
  nothingLanded();
});

test("the network says: try again later", async () => {
  breakFirst("sendTransaction", { status: "TRY_AGAIN_LATER", hash: "", latestLedger: 1 }, 3);
  assert.equal((await pay()).status, "sent");
  landedOnce();
});

test("the request never arrives", async () => {
  breakFirst("sendTransaction", "unreached", 2);
  assert.equal((await pay()).status, "sent");
  landedOnce();
});

test("the transaction arrives but the answer gets lost", async () => {
  breakFirst("sendTransaction", "unanswered");
  assert.equal((await pay()).status, "sent");
  landedOnce();
});

test("the answer gets lost, the transaction lands, and the node then objects to its own copy", async () => {
  const outbox: Outbox = {};
  standIn.breakWith((method, nth) => {
    if (method === "sendTransaction" && nth === 1) return "unanswered";
    return method === "getTransaction" && nth <= 4 ? "unreached" : undefined;
  });
  assert.equal((await pay(outbox)).status, "sent");
  landedOnce();
});

test("a stale sequence number is trouble, not a refusal", async () => {
  await pay();
  breakFirst("getLedgerEntries", "behind");
  const outcome = await pay();
  assert.equal(outcome.status === "trouble" && outcome.fate, "dropped");
  assert.match(outcome.status === "trouble" ? outcome.error : "", /txBadSeq/);
  landedOnce();
});

test("a script builds a new transaction after a stale sequence number", async () => {
  await pay();
  breakFirst("getLedgerEntries", "behind");
  await payByScript();
  assert.equal(standIn.ledger.applied.length, 2);
});

test("a node that is behind our own last transaction is asked again", async () => {
  const network = connect(standIn);
  await send(network, payer, transfer(), {});
  breakFirst("getLedgerEntries", "behind", 3);
  assert.equal((await send(network, payer, transfer(), {})).status, "sent");
});

test("the network stops answering: the end is open, and nothing else may be sent", async () => {
  const outbox: Outbox = {};
  standIn.breakWith((method) => (method === "getTransaction" ? "unreached" : undefined));
  const outcome = await pay(outbox);
  assert.ok(isOpen(outcome));
  await assert.rejects(pay(outbox), /may still land/);

  standIn.breakWith(() => undefined);
  assert.equal((await settle(connect(standIn), outbox))?.status, "sent");
  assert.equal(outbox.envelope, undefined);
  landedOnce();
});

test("a node that gets no new ledgers: the end is open after a few minutes, not never", async () => {
  const { sequence: latestLedger, closeTime } = standIn.ledger.now;
  const still = { status: "NOT_FOUND", latestLedger, latestLedgerCloseTime: String(closeTime), oldestLedger: 1, oldestLedgerCloseTime: "0" };
  standIn.breakWith((method) => {
    if (method === "sendTransaction") return { status: "PENDING", hash: "", latestLedger };
    return method === "getTransaction" ? still : undefined;
  });
  const started = Date.now();
  const outbox: Outbox = {};
  const outcome = await pay(outbox);
  assert.ok(isOpen(outcome));
  assert.match(outcome.status === "trouble" ? outcome.error : "", /no new ledgers/);
  assert.ok(Date.now() - started < 240_000);

  standIn.breakWith(() => undefined);
  const end = await settle(connect(standIn), outbox);
  assert.equal(end?.status === "trouble" && end.fate, "dropped");
  nothingLanded();
});

/** A node that was set up ten minutes ago, and knows nothing from before. */
const forgetful = (): void =>
  standIn.breakWith((method) => {
    const { sequence: latestLedger, closeTime } = standIn.ledger.now;
    const times = { latestLedgerCloseTime: String(closeTime), oldestLedgerCloseTime: String(closeTime - 600) };
    return method === "getTransaction" ? { status: "NOT_FOUND", latestLedger, oldestLedger: 2, ...times } : undefined;
  });

test("nobody remembers an old transaction: it is over, so the bot can go on", async () => {
  const outbox: Outbox = {};
  standIn.breakWith((method) => (method === "getTransaction" ? "unreached" : undefined));
  await pay(outbox);
  passTime(3_600);
  forgetful();
  const end = await settle(connect(standIn), outbox);
  assert.equal(end?.status === "trouble" && end.fate, "unknown");
  assert.ok(end && !isOpen(end));
  assert.equal(outbox.envelope, undefined);
});

test("nobody remembers an old transaction: a script does not send it again", async () => {
  const outbox: Outbox = {};
  standIn.breakWith((method) => (method === "getTransaction" ? "unreached" : undefined));
  await assert.rejects(payByScript(outbox));
  passTime(3_600);
  forgetful();
  await assert.rejects(payByScript(outbox), /nobody knows if the transaction landed/);
  landedOnce();
});

test("a node that stands still is noticed before anybody believes its prices", async () => {
  await connect(standIn).awake();
  standIn.ledger.before = standIn.ledger.now;
  standIn.breakWith(() => "behind");
  passTime(600);
  await assert.rejects(connect(standIn).awake(), /127\.0\.0\.1:\d+ gets no new ledgers\. Its newest one is 10 minutes old/);
});

test("a script that stops with an open end finds its transaction when it runs again", async () => {
  const outbox: Outbox = {};
  standIn.breakWith((method) => (method === "getTransaction" ? "unreached" : undefined));
  await assert.rejects(payByScript(outbox), /Stopped at "transfer".*may still land/);

  standIn.breakWith(() => undefined);
  await payByScript({ envelope: outbox.envelope });
  landedOnce();
});

test("a transaction that the network accepts and then loses is given up at its deadline", async () => {
  breakFirst("sendTransaction", { status: "PENDING", hash: "", latestLedger: 1 });
  const outcome = await pay();
  assert.equal(outcome.status === "trouble" && outcome.fate, "dropped");
  nothingLanded();
});

test("a script replaces a lost transaction, but only after its deadline", async () => {
  const started = Date.now();
  breakFirst("sendTransaction", { status: "PENDING", hash: "", latestLedger: 1 });
  await payByScript();
  assert.ok(Date.now() - started > 120_000, "the first transaction could still have landed");
  landedOnce();
});

/** One server of the network has not seen the last ledger yet. It takes a while to catch up. */
const forSeconds = (seconds: number, mishap: Mishap) => {
  const end = Date.now() + seconds * 1_000;
  standIn.breakWith((method) => (method === "sendTransaction" && Date.now() < end ? mishap : undefined));
};

test("a node that is one ledger behind does not know the sequence number yet, and is asked again", async () => {
  const net = new Testnet(connect(standIn));
  await net.send(payer, () => transfer(), "transfer");
  let built = 0;
  forSeconds(8, "behind");
  await net.send(payer, () => (built++, transfer()), "transfer");
  assert.equal(built, 1);
  assert.deepEqual(standIn.ledger.applied, ["token.transfer", "token.transfer"]);
});

test("a script waits for the next ledger before it builds a call again", async () => {
  // This server knows the newest ledger, but the part of it that takes transactions is late.
  const errorResultXdr = new xdr.TransactionResult({ feeCharged: 0n, result: xdr.TransactionResultResult.txBadSeq(), ext: xdr.TransactionResultExt.v0() }).toXdr("base64");
  forSeconds(8, { status: "ERROR", hash: "", latestLedger: 1e9, errorResultXdr });
  await payByScript();
  landedOnce();
});

test("a script does not repeat a call that a contract refused", async () => {
  const net = new Testnet(connect(standIn));
  let built = 0;
  const tooMuch = () => (built++, transfer(1_000_000n * 10_000_000n));
  await assert.rejects(net.send(payer, tooMuch, "transfer"), /does not hold that much \(10\)/);
  assert.equal(built, 1);
});

test("a failure on the ledger is a refusal only if the node gives the contract's code", async () => {
  const balance = `${XLM} balance ${payer.publicKey()}`;
  for (const [givesReasons, status] of [[true, "refused"], [false, "trouble"]] as const) {
    standIn.givesReasons = givesReasons;
    const money = standIn.ledger.now.state.get(balance);
    // The money is gone by the time the payment reaches the ledger.
    standIn.breakWith((method) => {
      if (method === "sendTransaction") standIn.ledger.edit(balance, 0n);
      return undefined;
    });
    const outcome = await pay();
    standIn.ledger.edit(balance, money);
    assert.equal(outcome.status, status);
    assert.ok(outcome.hash);
  }
});

test("no network fault is ever called a refusal, and nothing lands twice", async () => {
  const methods = ["getLedgerEntries", "simulateTransaction", "sendTransaction", "getTransaction"];
  for (const method of methods) {
    for (const mishap of ["unreached", "unanswered", "behind"] as const) {
      for (const times of [1, 2, 40]) {
        standIn.ledger.applied.length = 0;
        breakFirst(method, mishap, times);
        const outbox: Outbox = {};
        const outcome = await pay(outbox);
        const what = `${method} ${mishap} ${times} times: ${outcome.status}`;
        assert.notEqual(outcome.status, "refused", what);
        standIn.breakWith(() => undefined);
        const end = (await settle(connect(standIn), outbox)) ?? outcome;
        assert.equal(standIn.ledger.applied.length, end.status === "sent" ? 1 : 0, what);
      }
    }
  }
});

test("test XLM: waits for the account when the node is a moment behind", async () => {
  const key = Keypair.random().publicKey();
  await new Testnet(connect(standIn)).fund(key);
  assert.ok(await connect(standIn).sequence(key));
});

test("test XLM: asks friendbot again when it did not answer", async () => {
  breakFirst("friendbot", "unreached");
  const key = Keypair.random().publicKey();
  await new Testnet(connect(standIn)).fund(key);
  assert.ok(await connect(standIn).sequence(key));
});

test("test XLM: says so when friendbot stays silent", async () => {
  standIn.breakWith((method) => (method === "friendbot" ? "unreached" : undefined));
  await assert.rejects(new Testnet(connect(standIn)).fund(Keypair.random().publicKey()), /no test XLM/);
});
