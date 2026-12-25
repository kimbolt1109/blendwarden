/** Every sentence the web page puts together. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome, Trouble } from "../src/send.ts";
import { type Plan, REQUEST, type Reason, SCALE } from "../src/plan.ts";
import { amountText } from "../demo/deeds.ts";
import * as words from "../web/src/words.ts";

const tokens = { USDC: { symbol: "USDC", decimals: 7 }, XLM: { symbol: "XLM", decimals: 7 } };
const ONE = 10_000_000n;
const TRIGGER = (SCALE * 11n) / 10n;

const repay = { request_type: REQUEST.repay, address: "USDC", amount: 1_012_345_678n };
const add = { request_type: REQUEST.supplyCollateral, address: "XLM", amount: 250n * ONE };
const cancel = { request_type: REQUEST.cancelAuction, address: "ACCOUNT", amount: 0n };
const check = { request_type: REQUEST.withdrawCollateral, address: "XLM", amount: 1n };

const decided = (reason: Reason, over: Partial<Plan> = {}): Plan => ({
  reason,
  requests: [],
  healthBefore: 10_687_499n,
  healthAfter: 10_687_499n,
  reachesTarget: false,
  missing: [],
  ...over,
});
const rescue = decided("repay", { requests: [repay, add, check], healthAfter: 12_512_000n, reachesTarget: true });
const text = ({ lead, rest }: words.Said) => `${lead} ${rest}`.trim();

const idle: [Reason, Partial<Plan>, string][] = [
  ["healthy", { healthBefore: 12_214_285n }, "The bot waits. The loan’s health is 1.22, and the bot acts below 1.10."],
  ["no_debt", { healthBefore: null, healthAfter: null }, "The bot has nothing to do. The loan has no debt."],
  ["pool_not_usable", {}, "The bot can do nothing now. The pool is not open yet, so it takes no repayments."],
  [
    "auction_locked_by_pool_status",
    {},
    "The bot can do nothing now. A liquidation is running, and the pool does not allow anyone to cancel it at the moment.",
  ],
  [
    "budget_too_small",
    { missing: [{ asset: "USDC", symbol: "CCW6…MI75", decimals: 7, amount: 525_000_000n }] },
    "The bot can do nothing now. What it may use is too little to help. It would have to repay 52.5 USDC on top of that to bring health back to 1.10.",
  ],
  [
    "no_free_collateral",
    {},
    "The bot can do nothing now. Its call has to end by taking 0.0000001 of a token out of the loan, and the pool has lent out every such token.",
  ],
  [
    "loan_too_small",
    {},
    "The bot can do nothing now. The collateral is worth less than this pool accepts for any debt. The bot may neither add enough nor repay everything.",
  ],
];
for (const [reason, over, expected] of idle) {
  test(`why the bot does nothing: ${reason}`, () => {
    assert.equal(text(words.whyIdle(decided(reason, over), TRIGGER, tokens)), expected);
  });
  test(`the calculator, when the bot does nothing: ${reason}`, () => {
    const health = over.healthBefore === null ? "nothing is owed" : reason === "healthy" ? "health 1.22" : "health 1.06";
    const { start, ...said } = words.forecast(decided(reason, over), 5, TRIGGER, tokens);
    assert.equal(start, `XLM down 5%: ${health}.`);
    assert.equal(text(said), expected);
  });
}

test("the calculator, when the bot repays", () => {
  const { start, ...said } = words.forecast(rescue, 13, TRIGGER, tokens);
  assert.equal(start, "XLM down 13%: health 1.06.");
  assert.equal(
    text(said),
    "The bot would repay 101.23 USDC and add 250 XLM as collateral. That brings health to 1.25. The account needs that much to spare.",
  );
});

test("the calculator, when the bot also cancels a liquidation or repays everything", () => {
  const all = decided("repay_and_cancel_auction", { requests: [repay, cancel], healthAfter: null, reachesTarget: true });
  assert.equal(
    text(words.forecast(all, 30, TRIGGER, tokens)),
    "The bot would repay 101.23 USDC and cancel the liquidation. That pays off the whole debt. The account needs that much to spare.",
  );
});

test("the bot did its job", () => {
  const sent: Outcome = { status: "sent", hash: "ab", ledger: 5 };
  assert.deepEqual(words.botReport(rescue, sent, tokens, 12_509_999n), {
    tone: "good",
    lead: "Health went from 1.06 to 1.25.",
    rest: "The bot repaid 101.23 USDC and added 250 XLM as collateral. Blend checked the loan at the end of the same call.",
  });
  const cancelled = { ...rescue, requests: [cancel] };
  assert.match(text(words.botReport(cancelled, sent, tokens, 12_509_999n)), /The bot cancelled the liquidation\. Blend checked/);
  assert.match(words.botReport(rescue, sent, tokens, null).lead, /^Health was 1\.06\. Now nothing is owed\.$/);
});

test("the bot did what it could, and that was less than it aims for", () => {
  const sent: Outcome = { status: "sent", hash: "ab", ledger: 5 };
  const said = words.botReport({ ...rescue, reachesTarget: false }, sent, tokens, 11_000_000n);
  assert.match(said.rest, /same call\. A limit kept it from reaching its aim\.$/);
});

test("the bot did its job, but the new health cannot be read", () => {
  const said = words.botReport(rescue, { status: "sent", hash: "ab", ledger: 5 }, tokens, undefined);
  assert.equal(said.lead, "The call went through.");
  assert.match(said.rest, /^Health was 1\.06 before\. The new health could not be read\. The bot repaid/);
});

test("a contract refused the bot's call", () => {
  const error = "Blend: the loan would be unhealthy (1205)";
  assert.deepEqual(words.botReport(rescue, { status: "refused", code: 1205, error }, tokens), {
    tone: "bad",
    lead: "Refused.",
    rest: "Blend: the loan would be unhealthy (1205). Nothing was sent.",
  });
  const onLedger = words.botReport(rescue, { status: "refused", code: 1205, error, hash: "ab" }, tokens);
  assert.equal(onLedger.rest, "Blend: the loan would be unhealthy (1205). The call is on the ledger, but it changed nothing.");
});

test("two tokens are missing", () => {
  const missing = ["USDC", "XLM"].map((asset) => ({ asset, symbol: "x", decimals: 7, amount: 5n * ONE }));
  assert.match(words.whyIdle(decided("budget_too_small", { missing }), TRIGGER, tokens).rest, /repay 5 USDC and 5 XLM on top/);
});

test("the bot stopped before it sent anything", () => {
  assert.equal(text(words.roundStopped("fetch failed")), "The bot stopped before it could decide. fetch failed. Nothing was sent.");
});

test("trouble on the network is never called a refusal", () => {
  const trouble = (fate?: Trouble["fate"]): Outcome => ({ status: "trouble", error: "fetch failed", fate });
  const said = ([undefined, "open", "dropped", "failed", "unknown"] as const).map((fate) => words.botReport(rescue, trouble(fate), tokens));
  assert.deepEqual(said.map(({ lead }) => lead), [
    "No clear answer from the test network.",
    "The bot sent its call, but no answer came back.",
    "The call did not get onto the ledger.",
    "The call failed on the ledger.",
    "Nobody knows if the last call landed.",
  ]);
  assert.match(said[0]!.rest, /Nothing was sent\.$/);
  assert.match(said[1]!.rest, /^fetch failed\. Press the button again/);
  for (const answer of [...said, words.attemptAnswer({ ifItWorks: "Gone.", refusedWith: 4206 }, { status: "trouble", error: "fetch failed" })]) {
    assert.equal(answer.tone, "plain");
    assert.doesNotMatch(text(answer), /refuse/i);
    assert.match(answer.rest, /fetch failed\./);
  }
});

test("an attempt: what helps the owner is good news when it passes, a theft is good news when it is refused", () => {
  const theft = { ifItWorks: "The thief has 500 of your XLM.", refusedWith: 4206 };
  const help = { ifItWorks: "Your loan is a little safer." };
  const refused = { status: "refused", code: 4206, error: "BlendWarden: the money would leave the account (4206)" } as const;
  const passes = { status: "passes" } as const;
  assert.deepEqual(words.attemptAnswer(theft, passes), { tone: "bad", lead: "Goes through.", rest: "The thief has 500 of your XLM." });
  assert.deepEqual(words.attemptAnswer(theft, refused), {
    tone: "good",
    lead: "Refused.",
    rest: "BlendWarden: the money would leave the account (4206).",
  });
  assert.equal(words.attemptAnswer(help, passes).tone, "good");
  assert.equal(words.attemptAnswer(help, refused).tone, "bad");
});

test("a recorded step was sent, failed on the ledger, or was refused before it was sent", () => {
  const error = "BlendWarden: the money would leave the account (4206)";
  assert.deepEqual(words.stepAnswer({ part: "theft", outcome: "sent" }), { tone: "bad", lead: "Went through.", rest: "The thief had the XLM." });
  assert.deepEqual(words.stepAnswer({ part: "rescue", outcome: "sent" }), { tone: "plain", lead: "", rest: "" });
  assert.deepEqual(words.stepAnswer({ part: "theft", outcome: "failed", error }), {
    tone: "good",
    lead: "Failed on the ledger.",
    rest: "BlendWarden: the money would leave the account (4206).",
  });
  assert.deepEqual(words.stepAnswer({ part: "attempt", outcome: "refused", error }), {
    tone: "good",
    lead: "Refused before it was sent.",
    rest: "BlendWarden: the money would leave the account (4206).",
  });
});

test("how far XLM can fall", () => {
  assert.equal(words.fallAnswer(null), "A fall in XLM alone would not put this loan at risk.");
  assert.equal(words.fallAnswer(0), "This loan can be liquidated now.");
  assert.equal(words.fallAnswer(18.13), "It can be liquidated once XLM falls 18.1%.");
});

test("what a loan consists of", () => {
  const holding = (asset: string, amount: bigint) => ({ asset, symbol: "x", decimals: 7, amount, price: ONE, factor: ONE });
  const loan = { collateral: [holding("XLM", 10_000n * ONE)], debt: [holding("USDC", 700n * ONE)] };
  assert.equal(words.loanSummary(loan, 12_214_285n, tokens), "Lent: 10,000 XLM. Owed: 700 USDC. Health now: 1.22.");
  assert.match(words.loanSummary({ ...loan, collateral: [] }, 0n, tokens), /^Lent: nothing\./);
});

test("numbers: health is rounded down, small amounts do not become 0", () => {
  assert.equal(words.healthText(10_999_999n), "1.09");
  assert.equal(amountText(1n, 7), "0.0000001");
  assert.equal(amountText(12_345_678_900n, 7), "1,234.57");
});

test("when opening a loan stops half way", () => {
  assert.equal(
    text(words.openingStopped("Friendbot gave no test XLM: fetch failed")),
    "Not finished. Friendbot gave no test XLM: fetch failed. What is done stays done. Press the button to go on from here.",
  );
});
