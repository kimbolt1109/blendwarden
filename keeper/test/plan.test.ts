import assert from "node:assert/strict";
import { test } from "node:test";
import { type Budget, type Collateral, type Holding, REQUEST, type Request, SCALE, type Snapshot, plan } from "../src/plan.ts";

const ONE = 10_000_000n;
const thresholds = { trigger: 11_000_000n, target: 12_500_000n };
/** The demo's limits: USDC only for repaying, XLM only as collateral. */
const forRepaying: Budget = { balance: 1_000n * ONE, allowance: 300n * ONE, repayCap: 300n * ONE, collateralCap: 0n };
const forCollateral: Budget = { balance: 1_000n * ONE, allowance: 500n * ONE, repayCap: 0n, collateralCap: 500n * ONE };
const demoBudgets = { USDC: forRepaying, XLM: forCollateral };

const xlm = (amount: bigint, price: bigint): Holding => ({
  asset: "XLM", symbol: "XLM", decimals: 7, amount, price, factor: 7_500_000n,
});
const usdc = (amount: bigint): Holding => ({
  asset: "USDC", symbol: "USDC", decimals: 7, amount, price: ONE, factor: 9_500_000n,
});
/** Lent to a pool that takes more of it and can pay some of it out. */
const lent = (holding: Holding, over: Partial<Collateral> = {}): Collateral => ({ ...holding, canAdd: 1_000_000n * ONE, canWithdraw: true, ...over });
const loan = (price: bigint, over: Partial<Snapshot> = {}): Snapshot => ({
  account: "ACCOUNT",
  poolStatus: 0,
  minCollateral: ONE,
  auctionOpen: false,
  collateral: [lent(xlm(10_000n * ONE, price))],
  debt: [usdc(700n * ONE)],
  budgets: demoBudgets,
  maxRequests: 4,
  ...over,
});
const types = (p: ReturnType<typeof plan>) => p.requests.map((r) => r.request_type);
const oneUnitOf = (asset: string): Request => ({ request_type: REQUEST.withdrawCollateral, address: asset, amount: 1n });

/** What Blend decides at the end of a call, in the words of its source: validate_submit and calculate_from_positions. */
function blendAccepts({ collateral, debt, minCollateral }: Snapshot, requests: Request[], leastHealth = 10_000_100n): boolean {
  const moved = (type: number, asset: string) =>
    requests.filter((r) => r.request_type === type && r.address === asset).reduce((sum, { amount }) => sum + amount, 0n);
  const up = (a: bigint, b: bigint) => (a + b - 1n) / b;
  const backing = collateral.reduce((sum, { asset, amount, price, factor, decimals }) => {
    const tokens = amount + moved(REQUEST.supplyCollateral, asset) - moved(REQUEST.withdrawCollateral, asset);
    return sum + (price * ((tokens * factor) / SCALE)) / 10n ** BigInt(decimals);
  }, 0n);
  const owed = debt.reduce((sum, { asset, amount, price, factor, decimals }) => {
    // Two minutes of interest at 300 percent a year.
    const tokens = up(amount * 1_000_012n, 1_000_000n) - moved(REQUEST.repay, asset);
    return tokens <= 0n ? sum : sum + up(price * up(tokens * SCALE, factor), 10n ** BigInt(decimals));
  }, 0n);
  return owed === 0n || ((backing * SCALE) / owed >= leastHealth && backing >= minCollateral);
}

test("leaves a healthy loan alone", () => {
  const p = plan(loan(1_200_000n), thresholds);
  assert.equal(p.reason, "healthy");
  assert.deepEqual(p.requests, []);
  assert.equal(Number(p.healthBefore) / 1e7, 1.2214285);
});

test("repays just enough when the price falls, and ends with one unit that makes Blend check the loan", () => {
  const p = plan(loan(1_050_000n), thresholds);
  assert.equal(p.reason, "repay");
  assert.deepEqual(types(p), [REQUEST.repay, REQUEST.withdrawCollateral]);
  assert.ok(p.requests[0]!.amount > 101n * ONE && p.requests[0]!.amount < 102n * ONE);
  assert.deepEqual(p.requests[1], oneUnitOf("XLM"));
  assert.ok(p.healthAfter! >= thresholds.target && p.healthAfter! < 12_600_000n);
});

test("adds collateral when repaying alone is not enough", () => {
  const plenty = { balance: 9_000n * ONE, allowance: 9_000n * ONE, repayCap: 0n, collateralCap: 9_000n * ONE };
  const budgets = { USDC: { ...forRepaying, repayCap: 60n * ONE }, XLM: plenty };
  const p = plan(loan(1_050_000n, { budgets }), thresholds);
  assert.deepEqual(types(p), [REQUEST.repay, REQUEST.supplyCollateral, REQUEST.withdrawCollateral]);
  assert.equal(p.requests[0]!.amount, 60n * ONE);
  assert.ok(p.reachesTarget);
});

test("adds no more collateral than the pool takes, and none that counts for nothing", () => {
  const budgets = { XLM: { ...forCollateral, allowance: 1_000n * ONE, collateralCap: 1_000n * ONE } };
  const adding = (over: Partial<Collateral>) => {
    const collateral = [lent(xlm(10_000n * ONE, 1_000_000n), over)];
    return plan(loan(1_000_000n, { budgets, collateral, debt: [usdc(690n * ONE)] }), thresholds);
  };
  assert.equal(adding({}).requests[0]!.amount, 1_000n * ONE);
  assert.equal(adding({ canAdd: 700n * ONE }).requests[0]!.amount, 700n * ONE);
  assert.equal(adding({ canAdd: 0n }).reason, "budget_too_small");
  assert.equal(adding({ factor: 0n }).reason, "loan_too_small");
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

test("does not touch an auction that this pool status protects", () => {
  for (const poolStatus of [2, 3, 4, 5]) {
    const p = plan(loan(950_000n, { auctionOpen: true, poolStatus }), thresholds);
    assert.equal(p.reason, "auction_locked_by_pool_status");
    assert.deepEqual(p.requests, []);
  }
});

test("a frozen pool gets repayments only", () => {
  const budgets = { USDC: { ...forRepaying, repayCap: 10n * ONE }, XLM: forCollateral };
  assert.deepEqual(types(plan(loan(1_050_000n, { poolStatus: 5, budgets }), thresholds)), [REQUEST.repay, REQUEST.withdrawCollateral]);
  assert.equal(plan(loan(1_050_000n, { poolStatus: 6 }), thresholds).reason, "pool_not_usable");
});

test("helps as far as the limits go when that is enough for Blend", () => {
  const budgets = { USDC: { ...forRepaying, repayCap: 40n * ONE } };
  for (const auctionOpen of [false, true]) {
    const p = plan(loan(950_000n, { auctionOpen, budgets }), thresholds);
    assert.equal(p.requests[0]!.amount, 40n * ONE);
    assert.ok(p.healthAfter! > SCALE && p.healthAfter! < thresholds.trigger);
    assert.equal(p.reachesTarget, false);
  }
});

test("sends nothing when the loan would stay unhealthy, and says how much more it takes", () => {
  const budgets = { USDC: { ...forRepaying, repayCap: 10n * ONE } };
  for (const auctionOpen of [false, true]) {
    const p = plan(loan(950_000n, { auctionOpen, budgets }), thresholds);
    assert.equal(p.reason, "budget_too_small");
    assert.deepEqual(p.requests, []);
    assert.equal(p.healthAfter, p.healthBefore);
    // 10,000 XLM carry 615.34 USDC at a health of 1.10. The loan owes 700, and the bot may repay 10.
    const [missing, ...others] = p.missing;
    assert.deepEqual([missing!.asset, Number(missing!.amount) / 1e7 > 74.66, Number(missing!.amount) / 1e7 < 74.75], ["USDC", true, true]);
    assert.deepEqual(others, []);
  }
});

test("stays a little above the health of 1.0000100 at which Blend refuses", () => {
  const withCap = (repayCap: bigint) => plan(loan(950_000n, { budgets: { USDC: { ...forRepaying, repayCap } } }), thresholds);
  // 23.16 USDC would bring the loan to 1.0000517. A little interest, and Blend would refuse.
  assert.equal(withCap(231_600_000n).reason, "budget_too_small");
  assert.equal(withCap(233_000_000n).reason, "repay");
});

test("says what is missing token by token when one debt alone is not enough", () => {
  const debt = [usdc(400n * ONE), xlm(3_000n * ONE, 1_050_000n)];
  const p = plan(loan(1_050_000n, { collateral: [lent(xlm(400n * ONE, 1_050_000n))], debt, budgets: {} }), thresholds);
  assert.equal(p.reason, "budget_too_small");
  assert.deepEqual(p.missing.map(({ asset }) => asset), ["USDC", "XLM"]);
});

test("says so when nothing can be spent or nothing is owed", () => {
  const p = plan(loan(1_050_000n, { budgets: {} }), thresholds);
  assert.equal(p.reason, "budget_too_small");
  assert.equal(p.missing.length, 1);
  assert.equal(plan(loan(1_050_000n, { debt: [] }), thresholds).reason, "no_debt");
});

test("turns away thresholds that make no sense", () => {
  for (const wrong of [{ trigger: 12_000_000n, target: 11_000_000n }, { trigger: 11_000_000n, target: 11_000_000n }, { trigger: SCALE, target: 12_000_000n }]) {
    assert.throws(() => plan(loan(ONE), wrong), RangeError);
  }
});

test("a loan with too little collateral for the pool: everything or nothing", () => {
  // 100 XLM count for 7.88 dollars, and the pool wants 10.
  const small = { minCollateral: 10n * ONE, collateral: [lent(xlm(100n * ONE, 1_050_000n))], debt: [usdc(7n * ONE)] };
  const onlyUsdc = (repayCap: bigint) => ({ USDC: { ...forRepaying, repayCap } });
  const all = plan(loan(1_050_000n, { ...small, budgets: onlyUsdc(20n * ONE) }), thresholds);
  assert.deepEqual(types(all), [REQUEST.repay, REQUEST.withdrawCollateral]);
  assert.equal(all.healthAfter, null);
  for (const auctionOpen of [false, true]) {
    const nothing = plan(loan(1_050_000n, { ...small, auctionOpen, budgets: onlyUsdc(6n * ONE) }), thresholds);
    assert.equal(nothing.reason, "loan_too_small");
    assert.deepEqual(nothing.requests, []);
  }
  const grown = plan(loan(1_050_000n, { ...small, budgets: { XLM: forCollateral } }), thresholds);
  assert.deepEqual(types(grown), [REQUEST.supplyCollateral, REQUEST.withdrawCollateral]);
});

test("pays a little more than the whole debt, so that no interest is left. Blend gives the rest back", () => {
  const worthless = { minCollateral: 10n * ONE, collateral: [lent(xlm(ONE, 1_050_000n))], debt: [usdc(100n * ONE)] };
  const repaying = (repayCap: bigint) => plan(loan(1_050_000n, { ...worthless, budgets: { USDC: { ...forRepaying, repayCap } } }), thresholds);
  const p = repaying(200n * ONE);
  assert.ok(p.requests[0]!.amount > 100n * ONE && p.requests[0]!.amount < 101n * ONE);
  assert.equal(repaying(100n * ONE).reason, "loan_too_small", "to the last unit is not enough: a crumb of interest would stay");
});

test("the last unit comes from a token that the pool still has", () => {
  const both = (free: { XLM: boolean; USDC: boolean }) => [
    lent(xlm(9_900n * ONE, 1_050_000n), { canWithdraw: free.XLM }),
    lent(usdc(10n * ONE), { canWithdraw: free.USDC }),
  ];
  const last = (free: { XLM: boolean; USDC: boolean }, over: Partial<Snapshot> = {}) =>
    plan(loan(1_050_000n, { collateral: both(free), ...over }), thresholds);
  assert.deepEqual(last({ XLM: true, USDC: true }).requests.at(-1), oneUnitOf("XLM"));
  assert.deepEqual(last({ XLM: false, USDC: true }).requests.at(-1), oneUnitOf("USDC"));
  const none = last({ XLM: false, USDC: false });
  assert.equal(none.reason, "no_free_collateral");
  assert.deepEqual(none.requests, []);
  // Cancelling an auction takes nothing out of the pool.
  assert.equal(last({ XLM: false, USDC: false }, { auctionOpen: true }).reason, "repay_and_cancel_auction");
});

test("a token listed for repaying is never added as collateral, and the other way round", () => {
  const over = { collateral: [lent(usdc(700n * ONE))], debt: [xlm(5_000n * ONE, 1_050_000n)] };
  const p = plan(loan(1_050_000n, over), thresholds);
  assert.equal(p.reason, "budget_too_small");
  assert.deepEqual(p.requests, []);
});

test("a token with both jobs has one balance and one allowance, but a cap for each job", () => {
  const over = { collateral: [lent(xlm(10_000n * ONE, 1_050_000n)), lent(usdc(ONE))], debt: [usdc(780n * ONE)] };
  const both = (budget: Partial<Budget>) => ({
    ...over,
    budgets: { USDC: { balance: 1_000n * ONE, allowance: 1_000n * ONE, repayCap: 100n * ONE, collateralCap: 50n * ONE, ...budget } },
  });
  const amounts = (budget: Partial<Budget>) => plan(loan(1_050_000n, both(budget)), thresholds).requests.slice(0, -1).map((r) => r.amount / ONE);
  assert.deepEqual(amounts({}), [100n, 50n]);
  assert.deepEqual(amounts({ balance: 120n * ONE }), [100n, 20n]);
  assert.deepEqual(amounts({ allowance: 100n * ONE }), [100n]);
});

test("the request list is never longer than the guard accepts", () => {
  const poorAtRepaying = { USDC: { ...forRepaying, repayCap: 10n * ONE }, XLM: forCollateral };
  const p = plan(loan(1_050_000n, { budgets: poorAtRepaying, maxRequests: 2 }), thresholds);
  assert.deepEqual(types(p), [REQUEST.repay, REQUEST.withdrawCollateral]);
  const cancelling = plan(loan(950_000n, { auctionOpen: true, maxRequests: 2 }), thresholds);
  assert.deepEqual(types(cancelling), [REQUEST.repay, REQUEST.cancelAuction]);
});

/** The same numbers on every run. */
function dice(start: bigint): (below: bigint) => bigint {
  let seed = start;
  return (below) => {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) & 0xffff_ffff_ffff_ffffn;
    return (seed >> 16n) % below;
  };
}

function randomLoan(next: (below: bigint) => bigint): Snapshot {
  /** Half of the caps are zero, as for a token that is not listed for that job. */
  const cap = () => (next(2n) === 0n ? 0n : next(400n * ONE) + 1n);
  const budget = (): Budget => ({ balance: next(400n * ONE), allowance: next(400n * ONE), repayCap: cap(), collateralCap: cap() });
  const pool = (): Partial<Collateral> => ({ canAdd: next(4n) === 0n ? next(50n * ONE) : 1_000_000n * ONE, canWithdraw: next(4n) > 0n });
  const price = 500_000n + next(1_000_000n);
  // Every second loan has both tokens on both sides, and every fifth is tiny.
  const mixed = next(2n) === 0n;
  const size = next(5n) === 0n ? 1_000n : 1n;
  return loan(price, {
    auctionOpen: next(3n) === 0n,
    poolStatus: Number(next(7n)),
    collateral: [lent(xlm((10_000n * ONE) / size, price), pool()), ...(mixed ? [lent(usdc(1n + next(300n * ONE) / size), pool())] : [])],
    debt: [usdc(1n + next(1_500n * ONE) / size), ...(mixed ? [xlm(1n + next(2_000n * ONE) / size, price)] : [])],
    budgets: { USDC: budget(), XLM: budget() },
    maxRequests: 2 + Number(next(4n)),
  });
}

test("20,000 random loans: within every limit, always closed, and always something that Blend accepts", () => {
  const next = dice(0x5eed_2026n);
  const seen: Record<string, number> = {};
  let withBothJobs = 0;
  for (let i = 0; i < 20_000; i++) {
    const snapshot = randomLoan(next);
    const p = plan(snapshot, thresholds);
    seen[p.reason] = (seen[p.reason] ?? 0) + 1;
    assert.equal(p.missing.length > 0, p.reason === "budget_too_small");
    if (p.requests.length === 0) {
      assert.equal(p.healthAfter, p.healthBefore);
      continue;
    }

    const last = p.requests.at(-1)!;
    const free = snapshot.collateral.filter((h) => h.canWithdraw).map((h) => h.asset);
    if (snapshot.auctionOpen) assert.deepEqual(last, { request_type: REQUEST.cancelAuction, address: "ACCOUNT", amount: 0n });
    else assert.ok(free.some((asset) => asset === last.address) && last.request_type === REQUEST.withdrawCollateral && last.amount === 1n);
    assert.ok(p.requests.length <= snapshot.maxRequests);
    for (const { request_type, amount } of p.requests.slice(0, -1)) {
      assert.ok(amount > 0n && (request_type === REQUEST.repay || request_type === REQUEST.supplyCollateral));
    }
    if (snapshot.auctionOpen) assert.ok(snapshot.poolStatus <= 1);

    for (const [asset, limits] of Object.entries(snapshot.budgets)) {
      const spent = (type: number) =>
        p.requests.filter((r) => r.address === asset && r.request_type === type).reduce((total, r) => total + r.amount, 0n);
      const [repaid, added] = [spent(REQUEST.repay), spent(REQUEST.supplyCollateral)];
      assert.ok(repaid <= limits.repayCap && added <= limits.collateralCap);
      assert.ok(repaid + added <= limits.balance && repaid + added <= limits.allowance);
      const debt = snapshot.debt.find((h) => h.asset === asset)?.amount ?? 0n;
      assert.ok(repaid <= debt + debt / 10_000n + 1n, "repays more than is owed");
      assert.ok(added <= (snapshot.collateral.find((h) => h.asset === asset)?.canAdd ?? 0n));
      if (repaid > 0n && added > 0n) withBothJobs++;
    }
    assert.ok(blendAccepts(snapshot, p.requests), "Blend would refuse this");
    assert.ok(p.healthAfter === null || p.healthAfter >= p.healthBefore!);
    assert.equal(p.reachesTarget, p.healthAfter === null || p.healthAfter >= thresholds.target);
  }
  for (const reason of ["repay", "repay_and_cancel_auction", "budget_too_small", "loan_too_small", "no_free_collateral"]) {
    assert.ok(seen[reason]! > 200, `only ${seen[reason]} plans say ${reason}: ${JSON.stringify(seen)}`);
  }
  assert.ok(withBothJobs > 100, `only ${withBothJobs} plans used one token for both jobs`);
});

test("random loans whose budget is too small: the bot could not have helped, and what it says is missing is enough", () => {
  const next = dice(0xb0d9_e7n);
  let found = 0;
  for (let i = 0; i < 10_000; i++) {
    const snapshot = { ...randomLoan(next), maxRequests: 8 };
    const p = plan(snapshot, thresholds);
    if (p.reason !== "budget_too_small") continue;
    found++;
    const most = (b: Budget, cap: bigint) => least(cap, b.balance, b.allowance);
    const canAdd = snapshot.poolStatus <= 3 && Object.values(snapshot.budgets).some((b) => most(b, b.collateralCap) > 0n);
    const repayAll = Object.entries(snapshot.budgets).map(([address, b]) => ({ request_type: REQUEST.repay, address, amount: most(b, b.repayCap) }));
    // The bot stays away from Blend's limit of 1.0000100 by a ten-thousandth.
    if (!canAdd && p.healthBefore! < SCALE) assert.ok(!blendAccepts(snapshot, repayAll, 10_002_000n), "the bot could have helped");

    const budgets = { ...snapshot.budgets };
    for (const { asset, amount } of p.missing) {
      const { balance, allowance, repayCap, collateralCap } = budgets[asset]!;
      budgets[asset] = { balance: balance + amount, allowance: allowance + amount, repayCap: least(repayCap, balance, allowance) + amount, collateralCap };
    }
    const richer = plan({ ...snapshot, budgets }, thresholds);
    assert.ok(richer.requests.length > 0, richer.reason);
    assert.ok(richer.healthAfter === null || richer.healthAfter >= thresholds.trigger);
  }
  assert.ok(found > 1_000, `only ${found} budgets were too small`);
});

function least(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b < a ? b : a));
}
