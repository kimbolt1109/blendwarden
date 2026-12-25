/**
 * Decides what the keeper should send, from a snapshot of the pool. Pure: no
 * network, no clock, no key. All amounts are integers in the token's own units.
 * Factors and health are scaled by 10^7, prices by the pool's own oracle.
 */

export const SCALE = 10_000_000n;

export const REQUEST = { supplyCollateral: 2, withdrawCollateral: 3, repay: 5, cancelAuction: 9 } as const;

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

export interface Collateral extends Holding {
  /** Most the pool still takes of this token. */
  canAdd: bigint;
  /** False when the pool has lent out all of this token, so that nobody can take any out. */
  canWithdraw: boolean;
}

/** What the keeper may use of one token. Both jobs share one balance and one allowance. */
export interface Budget {
  /** Tokens sitting in the account. */
  balance: bigint;
  /** What the account still lets the pool pull. */
  allowance: bigint;
  /** The guard's limit for repaying in one call. */
  repayCap: bigint;
  /** The guard's limit for adding collateral in one call. */
  collateralCap: bigint;
}

/** What Blend looks at when it checks a loan. */
interface Position {
  collateral: Collateral[];
  debt: Holding[];
  /** The least the collateral has to be worth to the pool while anything is owed. In units of the price. */
  minCollateral: bigint;
}

export interface Snapshot extends Position {
  account: string;
  poolStatus: number;
  auctionOpen: boolean;
  budgets: Record<string, Budget>;
  /** The guard's limit for the length of the request list. */
  maxRequests: number;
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
  /** Blend would refuse all that the bot may do, or there is nothing left that it may do. */
  | "budget_too_small"
  /** The pool has lent out every token that could come back at the end of the call. */
  | "no_free_collateral"
  /** Blend wants more collateral for any debt at all, and the bot can neither add enough nor repay everything. */
  | "loan_too_small"
  | "pool_not_usable";

export type Amount = Pick<Holding, "asset" | "symbol" | "decimals" | "amount">;

export interface Plan {
  reason: Reason;
  requests: Request[];
  healthBefore: bigint | null;
  healthAfter: bigint | null;
  /** True when the plan reaches the target, false when it only helps. */
  reachesTarget: boolean;
  /** With budget_too_small: what the bot would have to repay on top of its budget to bring the loan back to the trigger. */
  missing: Amount[];
}

/** Interest grows and Blend rounds between our sums and its own, so every amount gets a ten-thousandth of room. */
const withRoom = (amount: bigint): bigint => ceilDiv(amount * 10_001n, 10_000n);

/** Blend refuses a call that leaves the loan below a health of 1.0000100. */
const LEAST_HEALTH = withRoom(10_000_100n);

export function checkThresholds({ trigger, target }: Thresholds): void {
  if (trigger < LEAST_HEALTH || target <= trigger) {
    throw new RangeError("The trigger must be above 1.0001, and the target above the trigger.");
  }
}

export function plan(snapshot: Snapshot, thresholds: Thresholds): Plan {
  checkThresholds(thresholds);
  const { trigger, target } = thresholds;
  const { auctionOpen, poolStatus } = snapshot;
  const before = health(snapshot);
  const stop = (reason: Reason, missing: Amount[] = []): Plan => ({
    reason,
    requests: [],
    healthBefore: before,
    healthAfter: before,
    reachesTarget: before === null || before >= target,
    missing,
  });
  if (before === null) return stop("no_debt");
  if (poolStatus > 5) return stop("pool_not_usable");
  if (auctionOpen && poolStatus > 1) return stop("auction_locked_by_pool_status");
  if (!auctionOpen && before >= trigger) return stop("healthy");

  const { requests, position } = rescue(snapshot, target);
  const closing = closingRequest(snapshot);
  const after = health(position);
  const isHelp = auctionOpen || after === null || after > before;
  if (after !== null && isTooSmall(position)) return stop("loan_too_small");
  if (!closing) return stop("no_free_collateral");
  if (!isHelp || (after !== null && after < LEAST_HEALTH)) return stop("budget_too_small", shortfall(position, trigger));
  return {
    reason: auctionOpen ? "repay_and_cancel_auction" : "repay",
    requests: [...requests, closing],
    healthBefore: before,
    healthAfter: after,
    reachesTarget: after === null || after >= target,
    missing: [],
  };
}

/** Takes one unit of collateral back into the account. Blend checks the loan's health at the end of every call that does this. */
export const oneUnitBack = (asset: string): Request => ({ request_type: REQUEST.withdrawCollateral, address: asset, amount: 1n });

/** The guard wants this at the end of every call. It makes Blend refuse the whole call if the loan would still be unhealthy. */
function closingRequest({ account, auctionOpen, collateral }: Snapshot): Request | undefined {
  if (auctionOpen) return { request_type: REQUEST.cancelAuction, address: account, amount: 0n };
  const free = byValue(collateral).find((h) => h.canWithdraw);
  return free && oneUnitBack(free.asset);
}

/** What to repay and what to add, within every limit, to bring the loan to `target`, and what the loan looks like then. */
function rescue(snapshot: Snapshot, target: bigint): { requests: Request[]; position: Position } {
  const position = copy(snapshot);
  const requests: Request[] = [];
  const purse = new Map(Object.entries(snapshot.budgets).map(([asset, b]) => [asset, min(b.balance, b.allowance)]));
  // The last place in the list belongs to the closing request.
  const room = snapshot.maxRequests - 1;
  const use = (request_type: number, asset: string, wanted: bigint, cap = 0n): bigint => {
    const left = purse.get(asset) ?? 0n;
    const amount = requests.length < room ? min(wanted, left, cap) : 0n;
    if (amount <= 0n) return 0n;
    requests.push({ request_type, address: asset, amount });
    purse.set(asset, left - amount);
    return amount;
  };

  // Repaying first: it needs less money than adding collateral for the same effect.
  for (const h of byValue(position.debt)) {
    repay(h, use(REQUEST.repay, h.asset, repaymentFor(position, h, target), snapshot.budgets[h.asset]?.repayCap));
  }
  for (const h of snapshot.poolStatus <= 3 ? byValue(position.collateral) : []) {
    const wanted = min(additionFor(position, h, target), h.canAdd);
    h.amount += use(REQUEST.supplyCollateral, h.asset, wanted, snapshot.budgets[h.asset]?.collateralCap);
  }
  return { requests, position };
}

/** What has to be repaid, from the largest debt down, to bring the loan to this health. */
function shortfall(position: Position, level: bigint): Amount[] {
  const rest = copy(position);
  return byValue(rest.debt).flatMap((h) => {
    const { asset, symbol, decimals } = h;
    const amount = repaymentFor(rest, h, level);
    repay(h, amount);
    return amount > 0n ? [{ asset, symbol, decimals, amount }] : [];
  });
}

function repaymentFor(position: Position, h: Holding, level: bigint): bigint {
  const bearable = isTooSmall(position) ? 0n : (backing(position) * SCALE) / level;
  const excess = burden(position) - bearable;
  return withRoom(min(tokens(h, ceilDiv(excess * h.factor, SCALE)), h.amount));
}

function additionFor(position: Position, h: Holding, level: bigint): bigint {
  if (h.factor === 0n || health(position) === null) return 0n;
  const needed = max(ceilDiv(burden(position) * level, SCALE), withRoom(position.minCollateral));
  return withRoom(tokens(h, ceilDiv((needed - backing(position)) * SCALE, h.factor)));
}

/** A debt ends only when a little more than all of it is paid. Otherwise a crumb of interest stays. Blend gives back what is too much. */
function repay(h: Holding, amount: bigint): void {
  h.amount = amount >= withRoom(h.amount) ? 0n : max(h.amount - amount, 1n);
}

/** Health factor scaled by 10^7, or null without debt. */
function health(position: Position): bigint | null {
  const owed = burden(position);
  return owed === 0n ? null : (backing(position) * SCALE) / owed;
}

const isTooSmall = (position: Position): boolean => backing(position) < withRoom(position.minCollateral);

/** What the collateral counts for, rounded down as Blend does. */
function backing({ collateral }: Position): bigint {
  return sum(collateral.map((h) => value(h, (h.amount * h.factor) / SCALE)));
}

/** What the debt counts for, rounded up as Blend does. */
function burden({ debt }: Position): bigint {
  return sum(debt.map((h) => ceilDiv(ceilDiv(h.amount * SCALE, h.factor) * h.price, unit(h))));
}

function value(h: Holding, amount: bigint): bigint {
  return (amount * h.price) / unit(h);
}

function tokens(h: Holding, worth: bigint): bigint {
  return ceilDiv(worth * unit(h), h.price);
}

const unit = ({ decimals }: Holding): bigint => 10n ** BigInt(decimals);

function copy({ collateral, debt, minCollateral }: Position): Position {
  return { collateral: collateral.map((h) => ({ ...h })), debt: debt.map((h) => ({ ...h })), minCollateral };
}

function byValue<T extends Holding>(holdings: T[]): T[] {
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

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
