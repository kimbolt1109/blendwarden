import assert from "node:assert/strict";
import { test } from "node:test";
import { REQUEST, SCALE, plan, type Budget, type Holding, type Snapshot } from "../src/plan.ts";

const ONE = 10_000_000n;
const thresholds = { trigger: 11_000_000n, target: 12_500_000n };
const generous: Budget = { balance: 1_000n * ONE, allowance: 300n * ONE, cap: 300n * ONE };

const xlm = (amount: bigint, price: bigint): Holding => ({
  asset: "XLM", symbol: "XLM", decimals: 7, amount, price, factor: 7_500_000n,
});
const usdc = (amount: bigint): Holding => ({
  asset: "USDC", symbol: "USDC", decimals: 7, amount, price: ONE, factor: 9_500_000n,
});
const loan = (price: bigint, over: Partial<Snapshot> = {}): Snapshot => ({
  account: "ACCOUNT",
  poolStatus: 0,
  auctionOpen: false,
  collateral: [xlm(10_000n * ONE, price)],
  debt: [usdc(700n * ONE)],
  budgets: { USDC: generous, XLM: { balance: 1_000n * ONE, allowance: 500n * ONE, cap: 500n * ONE } },
  ...over,
});
const types = (p: ReturnType<typeof plan>) => p.requests.map((r) => r.request_type);

test("leaves a healthy loan alone", () => {
  const p = plan(loan(1_200_000n), thresholds);
  assert.equal(p.reason, "healthy");
  assert.deepEqual(p.requests, []);
  assert.equal(Number(p.healthBefore) / 1e7, 1.2214285);
});

test("repays just enough when the price falls", () => {
  const p = plan(loan(1_050_000n), thresholds);
  assert.deepEqual(types(p), [REQUEST.repay]);
  assert.ok(p.requests[0]!.amount > 101n * ONE && p.requests[0]!.amount < 102n * ONE);
  assert.ok(p.healthAfter! >= thresholds.target && p.healthAfter! < 12_600_000n);
});

test("adds collateral when repaying alone is not enough", () => {
  const budgets = { USDC: { ...generous, cap: 60n * ONE }, XLM: { balance: 9_000n * ONE, allowance: 9_000n * ONE, cap: 9_000n * ONE } };
  const p = plan(loan(1_050_000n, { budgets }), thresholds);
  assert.deepEqual(types(p), [REQUEST.repay, REQUEST.supplyCollateral]);
  assert.equal(p.requests[0]!.amount, 60n * ONE);
  assert.ok(p.reachesTarget);
});

test("repays and cancels in one call once an auction runs", () => {
  const p = plan(loan(950_000n, { auctionOpen: true }), thresholds);
  assert.equal(p.reason, "repay_and_cancel_auction");
  assert.deepEqual(types(p), [REQUEST.repay, REQUEST.cancelAuction]);
  assert.deepEqual(p.requests.at(-1), { request_type: 9, address: "ACCOUNT", amount: 0n });
});

test("only cancels when the price recovered during the auction", () => {
  const p = plan(loan(1_300_000n, { auctionOpen: true }), thresholds);
  assert.deepEqual(types(p), [REQUEST.cancelAuction]);
});

test("sends nothing that Blend would refuse during an auction", () => {
  for (const poolStatus of [2, 3, 4, 5]) {
    const p = plan(loan(950_000n, { auctionOpen: true, poolStatus }), thresholds);
    assert.equal(p.reason, "auction_locked_by_pool_status");
    assert.deepEqual(p.requests, []);
  }
  const poor = { USDC: { ...generous, balance: ONE }, XLM: { ...generous, balance: 0n } };
  assert.equal(plan(loan(950_000n, { auctionOpen: true, budgets: poor }), thresholds).reason, "auction_needs_more_budget");
});

test("a frozen pool gets repayments only", () => {
  const budgets = { USDC: { ...generous, cap: 10n * ONE }, XLM: { ...generous, cap: 5_000n * ONE } };
  assert.deepEqual(types(plan(loan(1_050_000n, { poolStatus: 5, budgets }), thresholds)), [REQUEST.repay]);
  assert.equal(plan(loan(1_050_000n, { poolStatus: 6 }), thresholds).reason, "pool_not_usable");
});

test("says so when nothing can be spent or nothing is owed", () => {
  assert.equal(plan(loan(1_050_000n, { budgets: {} }), thresholds).reason, "no_budget");
  assert.equal(plan(loan(1_050_000n, { debt: [] }), thresholds).reason, "no_debt");
  assert.throws(() => plan(loan(ONE), { trigger: 12n * SCALE, target: 11n * SCALE }), RangeError);
});

test("20,000 random loans: within budget, never worse, cancel always last", () => {
  let seed = 0x5eed_2026n;
  const next = (below: bigint) => {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) & 0xffff_ffff_ffff_ffffn;
    return (seed >> 16n) % below;
  };
  let acted = 0;
  for (let i = 0; i < 20_000; i++) {
    const budget = (): Budget => ({ balance: next(400n * ONE), allowance: next(400n * ONE), cap: next(400n * ONE) + 1n });
    const snapshot = loan(500_000n + next(1_000_000n), {
      auctionOpen: next(3n) === 0n,
      poolStatus: Number(next(7n)),
      debt: [usdc(1n + next(1_500n * ONE))],
      budgets: { USDC: budget(), XLM: budget() },
    });
    const p = plan(snapshot, thresholds);
    if (p.requests.length > 0) acted++;
    const spent: Record<string, bigint> = {};
    p.requests.forEach((r, at) => {
      if (r.request_type === REQUEST.cancelAuction) {
        assert.equal(at, p.requests.length - 1);
        assert.ok(snapshot.auctionOpen && snapshot.poolStatus <= 1);
        return;
      }
      assert.ok(r.amount > 0n);
      spent[r.address] = (spent[r.address] ?? 0n) + r.amount;
    });
    for (const [asset, amount] of Object.entries(spent)) {
      const b = snapshot.budgets[asset]!;
      assert.ok(amount <= b.balance && amount <= b.allowance && amount <= b.cap);
    }
    if (p.healthAfter !== null) {
      assert.ok(p.healthAfter >= p.healthBefore!);
      if (p.reachesTarget && p.requests.length > 0) assert.ok(p.healthAfter >= thresholds.target);
    }
  }
  assert.ok(acted > 4_000, `only ${acted} plans acted`);
});
