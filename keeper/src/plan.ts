/**
 * Decides what the keeper should send, from a snapshot of the pool. Pure: no
 * network, no clock, no key. All amounts are integers in the token's own units;
 * prices and factors are integers scaled by 10^7.
 */

export const SCALE = 10_000_000n;

export const REQUEST = { supplyCollateral: 2, repay: 5, cancelAuction: 9 } as const;

export interface Holding {
  asset: string;
  symbol: string;
  decimals: number;
  /** Tokens lent as collateral, or owed. */
  amount: bigint;
  /** Price of one whole token. */
  price: bigint;
  /** Collateral factor for collateral, liability factor for debt. */
  factor: bigint;
}

export interface Budget {
  /** Tokens sitting in the account. */
  balance: bigint;
  /** What the account still lets the pool pull. */
  allowance: bigint;
  /** The guard's limit for one call. */
  cap: bigint;
}

export interface Snapshot {
  account: string;
  poolStatus: number;
  auctionOpen: boolean;
  collateral: Holding[];
  debt: Holding[];
  budgets: Record<string, Budget>;
}

export interface Thresholds {
  /** Act below this health factor. */
  trigger: bigint;
  /** Aim for this health factor. */
  target: bigint;
}

export interface Request {
  request_type: number;
  address: string;
  amount: bigint;
}

export type Reason =
  | "healthy"
  | "no_debt"
  | "repay"
  | "repay_and_cancel_auction"
  /** An auction is open and this pool status forbids cancelling it. */
  | "auction_locked_by_pool_status"
  /** An auction is open and the budget cannot bring the loan back above 1. */
  | "auction_needs_more_budget"
  /** No idle tokens, allowance or cap left. */
  | "no_budget"
  | "pool_not_usable";

export interface Plan {
  reason: Reason;
  requests: Request[];
  healthBefore: bigint | null;
  healthAfter: bigint | null;
  /** True when the plan reaches the target, false when it only helps. */
  reachesTarget: boolean;
}

/** Interest accrues between reading the pool and landing the transaction. */
const MARGIN_NUMERATOR = 10_010n;
const MARGIN_DENOMINATOR = 10_000n;

export function plan(snapshot: Snapshot, { trigger, target }: Thresholds): Plan {
  if (target <= trigger || trigger < SCALE) {
    throw new RangeError("The target must be above the trigger, and the trigger at least 1.");
  }
  let backing = sum(snapshot.collateral.map((h) => (value(h, h.amount) * h.factor) / SCALE));
  let owed = sum(snapshot.debt.map((h) => ceilDiv(value(h, h.amount) * SCALE, h.factor)));
  const before = health(backing, owed);
  const stop = (reason: Reason): Plan => ({
    reason,
    requests: [],
    healthBefore: before,
    healthAfter: before,
    reachesTarget: before === null || before >= target,
  });

  if (before === null) return stop("no_debt");
  if (snapshot.poolStatus > 5) return stop("pool_not_usable");
  const canCancel = snapshot.poolStatus <= 1;
  if (snapshot.auctionOpen && !canCancel) return stop("auction_locked_by_pool_status");
  if (!snapshot.auctionOpen && before >= trigger) return stop("healthy");

  const requests: Request[] = [];
  const left = new Map(
    Object.entries(snapshot.budgets).map(([asset, b]) => [asset, min(b.balance, b.allowance, b.cap)]),
  );
  const missing = () => health(backing, owed) !== null && health(backing, owed)! < target;

  // Repaying first: it needs less money than adding collateral for the same effect.
  for (const h of byValue(snapshot.debt)) {
    if (!missing()) break;
    const excess = owed - (backing * SCALE) / target;
    const wanted = withMargin(tokens(h, ceilDiv(excess * h.factor, SCALE)));
    const amount = min(wanted, h.amount, left.get(h.asset) ?? 0n);
    if (amount <= 0n) continue;
    requests.push({ request_type: REQUEST.repay, address: h.asset, amount });
    left.set(h.asset, (left.get(h.asset) ?? 0n) - amount);
    owed -= (value(h, amount) * SCALE) / h.factor;
  }

  const acceptsCollateral = snapshot.poolStatus <= 3;
  for (const h of acceptsCollateral ? byValue(snapshot.collateral) : []) {
    if (!missing()) break;
    const lacking = ceilDiv(owed * target, SCALE) - backing;
    const wanted = withMargin(tokens(h, ceilDiv(lacking * SCALE, h.factor)));
    const amount = min(wanted, left.get(h.asset) ?? 0n);
    if (amount <= 0n) continue;
    requests.push({ request_type: REQUEST.supplyCollateral, address: h.asset, amount });
    left.set(h.asset, (left.get(h.asset) ?? 0n) - amount);
    backing += (value(h, amount) * h.factor) / SCALE;
  }

  const after = health(backing, owed);
  const reachesTarget = after === null || after >= target;
  if (snapshot.auctionOpen) {
    // Blend checks the health after the cancel, so anything at or below 1 would fail.
    if (after !== null && after <= SCALE) return stop("auction_needs_more_budget");
    requests.push({ request_type: REQUEST.cancelAuction, address: snapshot.account, amount: 0n });
    return { reason: "repay_and_cancel_auction", requests, healthBefore: before, healthAfter: after, reachesTarget };
  }
  if (requests.length === 0) return stop("no_budget");
  return { reason: "repay", requests, healthBefore: before, healthAfter: after, reachesTarget };
}

/** Health factor scaled by 10^7, or null without debt. */
function health(backing: bigint, owed: bigint): bigint | null {
  return owed <= 0n ? null : (backing * SCALE) / owed;
}

function value(h: Holding, amount: bigint): bigint {
  return (amount * h.price) / 10n ** BigInt(h.decimals);
}

function tokens(h: Holding, worth: bigint): bigint {
  return ceilDiv(worth * 10n ** BigInt(h.decimals), h.price);
}

function withMargin(amount: bigint): bigint {
  return ceilDiv(amount * MARGIN_NUMERATOR, MARGIN_DENOMINATOR);
}

function byValue(holdings: Holding[]): Holding[] {
  return [...holdings].sort((a, b) => Number(value(b, b.amount) - value(a, a.amount)));
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return a <= 0n ? 0n : (a + b - 1n) / b;
}

function sum(values: bigint[]): bigint {
  return values.reduce((a, b) => a + b, 0n);
}

function min(...values: bigint[]): bigint {
  return values.reduce((a, b) => (b < a ? b : a));
}
