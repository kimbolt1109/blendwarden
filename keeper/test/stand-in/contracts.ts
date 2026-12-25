/**
 * Small models of the contracts the demo calls. They follow the rules this project
 * depends on: who has to sign, what a rule covers, what the guard lets through and
 * when Blend refuses. They have no interest and no rounding. The real contracts are
 * tested in tests/harness.
 */

import { Address, xdr } from "@stellar/stellar-sdk";
import { type Code, Mismatch, type Named, readType, writeType } from "./interfaces.ts";

/** One contract's part of the ledger, for reading. */
export interface Storage {
  readonly self: string;
  readonly ledger: number;
  /** Seconds since 1970. */
  readonly time: number;
  get<T>(key: string): T | undefined;
}

/** What a running contract can do. */
export interface Env extends Storage {
  set(key: string, value: unknown): void;
  /** Fails unless `who` signed exactly the running call. */
  requireAuth(who: string): void;
  /** The same for this contract, but with these arguments instead of the running ones. */
  requireAuthForArgs(who: string, args: xdr.ScVal[]): void;
  call(contract: string, name: string, args: Named): unknown;
  /** Creates a contract from code that was uploaded before. */
  deploy(wasmHash: string, id: string, args: Named): void;
  /** Stops with one of the contract's own errors, by name. */
  refuse(error: string): never;
}

export type Contract = Record<string, (e: Env, args: never) => unknown>;

const SCALE = 10_000_000n;

type Amounts = [token: string, amount: bigint][];
type Union<T extends string, V> = { tag: T; values: V[] };
type Signer = Union<"Delegated", string>;

interface Rule {
  id: number;
  context_type: { tag: string; values?: string[] };
  name: string;
  valid_until: number | null;
  signers: Signer[];
  signer_ids: number[];
  policies: string[];
  policy_ids: number[];
}

interface CallContext {
  contract: string;
  fn_name: string;
  args: xdr.ScVal[];
}

interface Request {
  request_type: number;
  address: string;
  amount: bigint;
}

interface WardenParams {
  pool: string;
  repay: Amounts;
  collateral: Amounts;
  max_requests: number;
  allow_claim: boolean;
}

const token: Contract = {
  decimals: () => 7,
  symbol: () => "TEST",
  balance: (e, { id }: { id: string }) => e.get<bigint>(`balance ${id}`) ?? 0n,
  allowance: (e, { from, spender }: { from: string; spender: string }) => allowed(e, from, spender),

  approve(e, { from, spender, amount, expiration_ledger }: { from: string; spender: string; amount: bigint; expiration_ledger: number }) {
    e.requireAuth(from);
    e.set(`allowance ${from} ${spender}`, { amount, until: expiration_ledger });
  },

  transfer(e, { from, to, amount }: { from: string; to: string; amount: bigint }) {
    e.requireAuth(from);
    move(e, from, to, amount);
  },

  transfer_from(e, { spender, from, to, amount }: { spender: string; from: string; to: string; amount: bigint }) {
    e.requireAuth(spender);
    const left = allowed(e, from, spender) - amount;
    if (left < 0n) e.refuse("AllowanceError");
    const { until } = e.get<{ until: number }>(`allowance ${from} ${spender}`)!;
    e.set(`allowance ${from} ${spender}`, { amount: left, until });
    move(e, from, to, amount);
  },
};

function allowed(e: Env, from: string, spender: string): bigint {
  const given = e.get<{ amount: bigint; until: number }>(`allowance ${from} ${spender}`);
  return given && given.until >= e.ledger ? given.amount : 0n;
}

function move(e: Env, from: string, to: string, amount: bigint): void {
  const rest = (e.get<bigint>(`balance ${from}`) ?? 0n) - amount;
  if (amount < 0n || rest < 0n) e.refuse("BalanceError");
  if (!to.startsWith("C") && e.get(`balance ${to}`) === undefined) e.refuse("TrustlineMissingError");
  e.set(`balance ${from}`, rest);
  e.set(`balance ${to}`, (e.get<bigint>(`balance ${to}`) ?? 0n) + amount);
}

const demoOracle: Contract = {
  __constructor: (e, { owner }: { owner: string }) => e.set("owner", owner),
  decimals: () => 7,
  set_price(e, { asset, price }: { asset: string; price: bigint }) {
    e.requireAuth(e.get<string>("owner")!);
    e.set(`price ${asset}`, price);
  },
  lastprice(e, { asset }: { asset: Union<string, string> }) {
    const price = e.get<bigint>(`price ${asset.values[0]}`);
    return price === undefined ? null : { price, timestamp: BigInt(e.time) };
  },
};

/** The BLND and USDC exchange. Its share token is what the backstop holds. */
const comet: Contract = {
  ...token,
  init: (e, { controller }: { controller: string }) => e.requireAuth(controller),
  join_pool(e, { pool_amount_out, user }: { pool_amount_out: bigint; user: string }) {
    e.requireAuth(user);
    e.set(`balance ${user}`, pool_amount_out);
  },
};

const backstop: Contract = {
  __constructor: (e, { backstop_token }: { backstop_token: string }) => e.set("token", backstop_token),
  deposit(e, { from, pool_address, amount }: { from: string; pool_address: string; amount: bigint }) {
    e.requireAuth(from);
    e.call(e.get<string>("token")!, "transfer", { from, to: e.self, amount });
    e.set(`deposit ${pool_address}`, amount);
    return amount;
  },
};

const poolFactory: Contract = {
  __constructor: (e, { pool_init_meta }: { pool_init_meta: Named }) => e.set("meta", pool_init_meta),
  deploy(e, args: { admin: string; name: string; salt: Uint8Array; oracle: string; backstop_take_rate: number; max_positions: number; min_collateral: bigint }) {
    e.requireAuth(args.admin);
    const { backstop: backstop_id, blnd_id, pool_hash } = e.get<{ backstop: string; blnd_id: string; pool_hash: Uint8Array }>("meta")!;
    const id = Address.contract(args.salt).toString();
    const { admin, name, oracle, max_positions, min_collateral } = args;
    const setup = { admin, name, oracle, bstop_rate: args.backstop_take_rate, max_positions, min_collateral, backstop_id, blnd_id };
    e.deploy(Buffer.from(pool_hash).toString("hex"), id, setup);
    return id;
  },
};

interface PoolSetup {
  admin: string;
  name: string;
  oracle: string;
  bstop_rate: number;
  max_positions: number;
  min_collateral: bigint;
  backstop_id: string;
  blnd_id: string;
}
interface Reserve {
  asset: string;
  index: number;
  c_factor: number;
  l_factor: number;
}
type Position = Record<"collateral" | "liabilities" | "supply", [index: number, amount: bigint][]>;
/** All that people have lent and borrowed of one token. */
type Total = Record<"lent" | "borrowed", bigint>;

const WITH_COLLATERAL = 2;
const WITHDRAW_COLLATERAL = 3;
const BORROW = 4;
const REPAY = 5;
const CANCEL = 9;

const pool: Contract = {
  __constructor(e, setup: PoolSetup) {
    e.set("setup", setup);
    e.set("status", 6);
    e.set("reserves", []);
  },
  queue_set_reserve(e, { asset, metadata }: { asset: string; metadata: Reserve }) {
    e.requireAuth(e.get<PoolSetup>("setup")!.admin);
    e.set(`queued ${asset}`, { ...metadata, asset });
  },
  set_reserve(e, { asset }: { asset: string }) {
    const reserves = e.get<Reserve[]>("reserves")!;
    const queued = e.get<Reserve>(`queued ${asset}`) ?? e.refuse("InitNotUnlocked");
    e.set("reserves", [...reserves, { ...queued, index: reserves.length }]);
    return reserves.length;
  },
  set_status(e, { pool_status }: { pool_status: number }) {
    e.requireAuth(e.get<PoolSetup>("setup")!.admin);
    e.set("status", pool_status);
  },
  update_status: (e) => e.get<number>("status"),
  submit: (e, args: Submit) => submit(e, args, false),
  submit_with_allowance: (e, args: Submit) => submit(e, args, true),
  new_auction(e, { user, bid, lot, percent }: { user: string; bid: string[]; lot: string[]; percent: number }) {
    if (isHealthy(e, user)) e.refuse("InvalidLiquidation");
    const share = (side: "liabilities" | "collateral") => (asset: string) =>
      [asset, (amountOf(e, user, side, asset) * BigInt(percent)) / 100n] as [string, bigint];
    const auction = { bid: bid.map(share("liabilities")), lot: lot.map(share("collateral")), block: e.ledger };
    e.set(`auction ${user}`, auction);
    return auction;
  },
};

interface Submit {
  from: string;
  spender: string;
  to: string;
  requests: Request[];
}

function submit(e: Env, { from, spender, to, requests }: Submit, byAllowance: boolean): Position {
  e.requireAuth(spender);
  if (from !== spender) e.requireAuth(from);
  // The pool settles each token once, at the end. Below zero, the spender pays.
  const due = new Map<string, bigint>();
  for (const request of requests) {
    const amount = apply(e, from, request);
    if (amount !== 0n) due.set(request.address, (due.get(request.address) ?? 0n) + amount);
  }
  checkLoan(e, from, requests);
  for (const [token, amount] of due) {
    if (amount > 0n) e.call(token, "transfer", { from: e.self, to, amount });
    else if (byAllowance) e.call(token, "transfer_from", { spender: e.self, from: spender, to: e.self, amount: -amount });
    else e.call(token, "transfer", { from: spender, to: e.self, amount: -amount });
  }
  return positionOf(e, from);
}

/** Does one request and says how many tokens the pool owes for it. Below zero, the pool gets them. */
function apply(e: Env, user: string, { request_type, address, amount }: Request): bigint {
  const status = e.get<number>("status")!;
  if (status > 1 && [BORROW, CANCEL].includes(request_type)) e.refuse("InvalidPoolStatus");
  if (status > 3 && [0, WITH_COLLATERAL].includes(request_type)) e.refuse("InvalidPoolStatus");
  if (request_type === 0) return -change(e, user, "supply", address, amount);
  if (request_type === WITH_COLLATERAL) return -change(e, user, "collateral", address, amount);
  // Nobody can repay or take back more than there is.
  const most = (side: keyof Position) => least(amount, amountOf(e, user, side, address));
  if (request_type === REPAY) return change(e, user, "liabilities", address, -most("liabilities"));
  if (request_type === WITHDRAW_COLLATERAL) return takeOut(e, address, -change(e, user, "collateral", address, -most("collateral")));
  if (request_type === BORROW) return takeOut(e, address, change(e, user, "liabilities", address, amount));
  if (request_type !== CANCEL || !e.get(`auction ${user}`)) e.refuse("BadRequest");
  e.set(`auction ${user}`, undefined);
  return 0n;
}

/** Tokens leave the pool only while some of them are not lent out. */
function takeOut(e: Env, asset: string, amount: bigint): bigint {
  const { lent, borrowed } = totalOf(e, asset);
  if (borrowed * SCALE > lent * (SCALE - 1n)) e.refuse("InvalidUtilRate");
  return amount;
}

/** What Blend checks at the end of every call. It looks at the health only after a request that could have made it worse. */
function checkLoan(e: Env, user: string, requests: Request[]): void {
  if (e.get(`auction ${user}`)) e.refuse("AuctionInProgress");
  const looksAtHealth = requests.some((r) => [WITHDRAW_COLLATERAL, BORROW, CANCEL].includes(r.request_type));
  if (!looksAtHealth || positionOf(e, user).liabilities.length === 0) return;
  if (!isHealthy(e, user)) e.refuse("InvalidHf");
  if (weigh(e, user).backing < e.get<PoolSetup>("setup")!.min_collateral) e.refuse("MinCollateralNotMet");
}

function positionOf(e: Env, user: string): Position {
  return e.get<Position>(`position ${user}`) ?? { collateral: [], liabilities: [], supply: [] };
}

function reserveOf(e: Env, asset: string): Reserve {
  return e.get<Reserve[]>("reserves")!.find((r) => r.asset === asset) ?? e.refuse("InternalReserveNotFound");
}

function amountOf(e: Env, user: string, side: keyof Position, asset: string): bigint {
  const { index } = reserveOf(e, asset);
  return positionOf(e, user)[side].find(([i]) => i === index)?.[1] ?? 0n;
}

const totalOf = (e: Storage, asset: string): Total => e.get<Total>(`total ${asset}`) ?? { lent: 0n, borrowed: 0n };

/** Changes one amount, and gives the change back. */
function change(e: Env, user: string, side: keyof Position, asset: string, by: bigint): bigint {
  const { index } = reserveOf(e, asset);
  if (by === 0n) e.refuse(side === "liabilities" ? "InvalidDTokenBurnAmount" : "InvalidBTokenBurnAmount");
  const amount = amountOf(e, user, side, asset) + by;
  const position = positionOf(e, user);
  const others = position[side].filter(([i]) => i !== index);
  const entries: [number, bigint][] = amount === 0n ? others : [...others, [index, amount]];
  e.set(`position ${user}`, { ...position, [side]: entries.sort(([a], [b]) => a - b) });
  const total = totalOf(e, asset);
  const kind = side === "liabilities" ? "borrowed" : "lent";
  e.set(`total ${asset}`, { ...total, [kind]: total[kind] + by });
  return by;
}

function isHealthy(e: Env, user: string): boolean {
  const { backing, owed } = weigh(e, user);
  return backing * SCALE >= owed * 10_000_100n;
}

function weigh(e: Env, user: string): { backing: bigint; owed: bigint } {
  const { oracle } = e.get<PoolSetup>("setup")!;
  const worth = (side: keyof Position, count: (value: bigint, r: Reserve) => bigint) =>
    positionOf(e, user)[side].reduce((sum, [index, amount]) => {
      const reserve = e.get<Reserve[]>("reserves")![index]!;
      const { price } = e.call(oracle, "lastprice", { asset: { tag: "Stellar", values: [reserve.asset] } }) as { price: bigint };
      return sum + count((amount * price) / SCALE, reserve);
    }, 0n);
  const backing = worth("collateral", (value, r) => (value * BigInt(r.c_factor)) / SCALE);
  const owed = worth("liabilities", (value, r) => (value * SCALE) / BigInt(r.l_factor));
  return { backing, owed };
}

const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** What clients read straight from the pool's storage, or undefined when there is no such entry. */
export function poolEntry(e: Storage, key: xdr.ScVal): xdr.ScVal | undefined {
  const reserves = e.get<Reserve[]>("reserves")!;
  if (key.type === "scvSymbol") return xdr.ScVal.scvVec(reserves.map((r) => Address.fromString(r.asset).toScVal()));
  const { tag, values } = readType("pool", "PoolDataKey", key) as Union<string, unknown>;
  if (tag === "ResConfig") return writeType("pool", "ReserveConfig", reserves.find((r) => r.asset === values[0]));
  if (tag === "ResData") {
    const rate = 1_000_000_000_000n;
    const { lent, borrowed } = totalOf(e, String(values[0]));
    const amounts = { b_rate: rate, d_rate: rate, b_supply: lent, d_supply: borrowed, backstop_credit: 0n, ir_mod: SCALE };
    return writeType("pool", "ReserveData", { ...amounts, last_time: BigInt(e.time) });
  }
  if (tag === "Positions") {
    const position = e.get<Position>(`position ${values[0]}`);
    return position && writeType("pool", "Positions", position);
  }
  if (tag === "Auction") {
    const auction = e.get(`auction ${(values[0] as { user: string }).user}`);
    return auction === undefined ? undefined : writeType("pool", "AuctionData", auction);
  }
  return undefined;
}

export function poolInstance(e: Storage): Record<string, xdr.ScVal> {
  const setup = e.get<PoolSetup>("setup")!;
  const { bstop_rate, max_positions, min_collateral, oracle } = setup;
  return {
    Admin: Address.fromString(setup.admin).toScVal(),
    Backstop: Address.fromString(setup.backstop_id).toScVal(),
    Config: writeType("pool", "PoolConfig", { bstop_rate, max_positions, min_collateral, oracle, status: e.get("status") }),
    Name: xdr.ScVal.scvString(setup.name),
  };
}

const wardenAccount: Contract = {
  __constructor(e, { owner }: { owner: Signer }) {
    addRule(e, { context_type: { tag: "Default" }, name: "owner", valid_until: null, signers: [owner], policies: [] });
  },

  add_context_rule(e, args: Omit<NewRule, "policies"> & { policies: [string, xdr.ScVal][] }) {
    e.requireAuth(e.self);
    if (args.valid_until !== null && args.valid_until < e.ledger) e.refuse("PastValidUntil");
    const rule = addRule(e, { ...args, policies: args.policies.map(([policy]) => policy) });
    for (const [policy, install_params] of args.policies) {
      e.call(policy, "install", { install_params, context_rule: rule, smart_account: e.self });
    }
    return rule;
  },

  get_context_rule: (e, { context_rule_id }: { context_rule_id: number }) => e.get<Rule>(`rule ${context_rule_id}`) ?? e.refuse("ContextRuleNotFound"),

  remove_context_rule(e, { context_rule_id }: { context_rule_id: number }) {
    e.requireAuth(e.self);
    if (!e.get<Rule>(`rule ${context_rule_id}`)) e.refuse("ContextRuleNotFound");
    e.set(`rule ${context_rule_id}`, undefined);
  },

  get_context_rules_count: (e) =>
    Array.from({ length: e.get<number>("next rule") ?? 0 }, (_, id) => e.get<Rule>(`rule ${id}`)).filter(Boolean).length,

  __check_auth(e, { signature_payload, signatures, auth_contexts }: {
    signature_payload: Uint8Array;
    signatures: { context_rule_ids: number[]; signers: [Signer, Uint8Array][] };
    auth_contexts: Union<"Contract", CallContext>[];
  }) {
    const { context_rule_ids, signers } = signatures;
    if (context_rule_ids.length !== auth_contexts.length) e.refuse("ContextRuleIdsLengthMismatch");
    const present = signers.map(([signer]) => signer);
    const checked = auth_contexts.map((context, i) => {
      const rule = e.get<Rule>(`rule ${context_rule_ids[i]}`) ?? e.refuse("ContextRuleNotFound");
      const covered = rule.context_type.tag === "Default" || rule.context_type.values?.[0] === context.values[0]!.contract;
      const matched = rule.signers.filter((signer) => present.some((p) => same(p, signer)));
      const expired = rule.valid_until !== null && rule.valid_until < e.ledger;
      const signedByAll = matched.length === rule.signers.length;
      if (expired || !covered || (rule.policies.length === 0 && !signedByAll)) e.refuse("UnvalidatedContext");
      return { context, rule, matched };
    });
    const digest = writeType("warden_account", "AuthDigestPreimage", { account: e.self, context_rule_ids, signature_payload });
    for (const signer of present) {
      if (!checked.some(({ rule }) => rule.signers.some((s) => same(s, signer)))) e.refuse("UnauthorizedSigner");
      e.requireAuthForArgs(signer.values[0]!, [digest]);
    }
    for (const { context, rule, matched } of checked) {
      for (const policy of rule.policies) {
        e.call(policy, "enforce", { context, authenticated_signers: matched, context_rule: rule, smart_account: e.self });
      }
    }
  },
};

type NewRule = Pick<Rule, "context_type" | "name" | "valid_until" | "signers" | "policies">;

function addRule(e: Env, rule: NewRule): Rule {
  const id = e.get<number>("next rule") ?? 0;
  const added = { ...rule, id, signer_ids: rule.signers.map((_, i) => i), policy_ids: rule.policies.map((_, i) => i) };
  e.set(`rule ${id}`, added);
  e.set("next rule", id + 1);
  return added;
}

const same = (a: Signer, b: Signer): boolean => a.tag === b.tag && a.values[0] === b.values[0];

const MIN_REQUESTS = 2;
const MAX_REQUESTS = 8;

/** The rules of contracts/blend-guard/src/rules.rs. */
const blendGuard: Contract = {
  install(e, { install_params, context_rule, smart_account }: { install_params: WardenParams; context_rule: Rule; smart_account: string }) {
    e.requireAuth(smart_account);
    const { pool: covered, repay, collateral, max_requests } = install_params;
    const { tag, values } = context_rule.context_type;
    const caps = [...repay, ...collateral];
    const isThisPool = tag === "CallContract" && values?.[0] === covered;
    const inRange = (n: number, from: number) => n >= from && n <= MAX_REQUESTS;
    const valid = isThisPool && inRange(caps.length, 1) && inRange(max_requests, MIN_REQUESTS);
    if (!valid || caps.some(([, cap]) => cap <= 0n)) e.refuse("InvalidParams");
    e.set(`params ${smart_account} ${context_rule.id}`, install_params);
  },

  get_params: (e, { smart_account, context_rule_id }: { smart_account: string; context_rule_id: number }) =>
    e.get<WardenParams>(`params ${smart_account} ${context_rule_id}`) ?? null,

  enforce(e, { context, authenticated_signers, context_rule, smart_account }: {
    context: Union<"Contract", CallContext>;
    authenticated_signers: Signer[];
    context_rule: Rule;
    smart_account: string;
  }) {
    const params = e.get<WardenParams>(`params ${smart_account} ${context_rule.id}`) ?? e.refuse("NotInstalled");
    if (authenticated_signers.length === 0) e.refuse("NoSigner");
    const { contract, fn_name, args } = context.values[0]!;
    if (contract !== params.pool) e.refuse("WrongContract");
    if (fn_name !== "submit_with_allowance") e.refuse("WrongFunction");
    if (args.length !== 4) e.refuse("WrongArity");
    if (args.slice(0, 3).some((who) => Address.fromScVal(who).toString() !== smart_account)) e.refuse("NotSelf");
    checkRequests(e, params, smart_account, args[3]!);
  },
};

function checkRequests(e: Env, params: WardenParams, account: string, list: xdr.ScVal): void {
  const requests = readRequests(list) ?? e.refuse("BadRequests");
  if (requests.length === 0 || requests.length > params.max_requests) e.refuse("RequestCount");
  const left = { [REPAY]: new Map(params.repay), [WITH_COLLATERAL]: new Map(params.collateral) };
  for (const [i, { request_type, address, amount }] of requests.entries()) {
    const isLast = i === requests.length - 1;
    if (request_type === WITHDRAW_COLLATERAL && isLast && amount === 1n) return;
    if (request_type === CANCEL) {
      if (isLast && amount === 0n && address === account) return;
      e.refuse("BadCancel");
    }
    const caps = left[request_type as typeof REPAY] ?? e.refuse("TypeNotAllowed");
    const rest = caps.get(address) ?? e.refuse("ReserveNotAllowed");
    if (amount <= 0n || amount > rest) e.refuse("AmountOutOfRange");
    caps.set(address, rest - amount);
  }
  e.refuse("NoHealthCheck");
}

function readRequests(list: xdr.ScVal): Request[] | undefined {
  try {
    if (list.type === "scvVec") return (list.vec ?? []).map((item) => readType("pool", "Request", item) as Request);
  } catch (error) {
    if (!(error instanceof Mismatch)) throw error;
  }
  return undefined;
}

export const contracts: Record<Code, Contract> = {
  token,
  comet,
  backstop,
  pool_factory: poolFactory,
  pool,
  demo_oracle: demoOracle,
  blend_guard: blendGuard,
  warden_account: wardenAccount,
};
