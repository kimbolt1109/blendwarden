/** Reads the pool and sends the keeper's calls. */

import { PoolUser, PoolV2, Positions, type ReserveConfigV2 } from "@blend-capital/blend-sdk";
import { Account, Address, Contract, type Keypair, StrKey, TransactionBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Network } from "./network.ts";
import type { Budget, Collateral, Holding, Request, Snapshot } from "./plan.ts";
import type { Readiness } from "./ready.ts";
import { address, i128, list, struct, symbol, u32 } from "./scval.ts";
import { type Outbox, type Outcome, send, settle, signedCall, simulationTrouble } from "./send.ts";

export interface Target {
  pool: string;
  account: string;
  guard: string;
  ruleId: number;
}

/** The guard's limits for one rule: token by token, the most for one call. */
interface Limits {
  repay: Record<string, bigint>;
  collateral: Record<string, bigint>;
  max_requests: number;
}

export class Chain {
  private readonly network: Network;
  private readonly target: Target;
  private readonly keeper: Keypair;
  private readonly outbox: Outbox;
  private sequence?: string;

  constructor(network: Network, target: Target, keeper: Keypair, outbox: Outbox = {}) {
    this.network = network;
    this.target = target;
    this.keeper = keeper;
    this.outbox = outbox;
  }

  async snapshot(): Promise<Snapshot & Readiness> {
    const { pool, account, ruleId } = this.target;
    await this.network.awake();
    // This comes before the loan. A call from before a restart may still be on its way. If it lands after
    // this line, it uses up the sequence number, and the call for this snapshot cannot land too.
    const payer = await this.network.account(this.keeper.publicKey());
    this.sequence = payer?.sequence;
    const [loan, auction, limits, rule] = await Promise.all([
      readLoan(this.network, pool, account),
      this.network.entry(auctionKey(pool, account)),
      this.limits(),
      readContract(this.network, account, "get_context_rule", [u32(ruleId)]) as Promise<{ valid_until?: number | null }>,
    ]);
    const assets = [...new Set([...Object.keys(limits.repay), ...Object.keys(limits.collateral)])];
    const budgets = await Promise.all(assets.map((asset) => this.budget(asset, limits)));
    return {
      ...loan,
      account,
      auctionOpen: auction !== undefined,
      maxRequests: limits.max_requests,
      budgets: Object.fromEntries(assets.map((asset, i) => [asset, budgets[i]!])),
      ruleEnds: rule.valid_until ?? null,
      feeMoney: payer?.balance ?? 0n,
    };
  }

  /** Sends one call for the last snapshot. Settle an open call first. */
  submit(requests: Request[]): Promise<Outcome> {
    const { pool, account, ruleId } = this.target;
    const self = address(account);
    const args = [self, self, self, requestsToScVal(requests)];
    const call = { account, ruleId, contract: pool, functionName: "submit_with_allowance", args };
    return send(this.network, this.keeper, signedCall(this.network, call, this.keeper), this.outbox, this.sequence);
  }

  /** What became of the last call, if its end was still open. */
  settle(): Promise<Outcome | undefined> {
    return settle(this.network, this.outbox);
  }

  private async limits(): Promise<Limits> {
    const { guard, account, ruleId } = this.target;
    const params = (await readContract(this.network, guard, "get_params", [address(account), u32(ruleId)])) as Limits | null;
    if (!params) throw new Error("BlendWarden is not installed on this account's rule.");
    return params;
  }

  private async budget(asset: string, { repay, collateral }: Limits): Promise<Budget> {
    const owner = address(this.target.account);
    const spender = address(this.target.pool);
    const [balance, allowance] = await Promise.all([
      readContract(this.network, asset, "balance", [owner]),
      readContract(this.network, asset, "allowance", [owner, spender]),
    ]);
    return {
      balance: balance as bigint,
      allowance: allowance as bigint,
      repayCap: repay[asset] ?? 0n,
      collateralCap: collateral[asset] ?? 0n,
    };
  }
}

/** Asks a contract something that needs no signature. If it refuses, the error's cause has the contract's code. */
export async function readContract(network: Network, contract: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
  const nobody = new Account(StrKey.encodeEd25519PublicKey(new Uint8Array(32)), "0");
  const call = new TransactionBuilder(nobody, { fee: "100", networkPassphrase: network.passphrase })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(30)
    .build();
  const simulation = await network.ask(() => network.server.simulateTransaction(call));
  if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
    const cause = rpc.Api.isSimulationError(simulation) ? simulationTrouble(simulation) : undefined;
    throw new Error(`Could not read ${method} from ${short(contract)}: ${cause?.error ?? "no result"}`, { cause });
  }
  return scValToNative(simulation.result.retval);
}

export type Loan = Pick<Snapshot, "poolStatus" | "minCollateral" | "collateral" | "debt"> & { ledger: number };

/** One account's position in one pool, at the pool's own prices. */
export async function readLoan(network: Network, poolId: string, account: string): Promise<Loan> {
  const [pool, entry] = await Promise.all([
    readPool(network, poolId),
    network.entry(Positions.ledgerKey(poolId, account)),
  ]);
  const positions = entry ? Positions.fromLedgerEntryData(entry) : new Positions(new Map(), new Map(), new Map());
  const user = new PoolUser(account, positions, new Map());
  const amounts = [...pool.reserves.values()].map((reserve) => ({
    asset: reserve.assetId,
    lent: user.getCollateral(reserve),
    owed: user.getLiabilities(reserve),
  }));
  const held = amounts.filter(({ lent, owed }) => lent > 0n || owed > 0n);
  const sides = await Promise.all(
    held.map(async ({ asset, lent, owed }) => {
      const { collateral, debt } = await readTerms(network, pool, asset);
      return { collateral: { ...collateral, amount: lent }, debt: { ...debt, amount: owed } };
    }),
  );
  return {
    ledger: pool.metadata.latestLedger,
    poolStatus: pool.metadata.status,
    minCollateral: pool.metadata.minCollateral,
    collateral: sides.map((side) => side.collateral).filter(({ amount }) => amount > 0n),
    debt: sides.map((side) => side.debt).filter(({ amount }) => amount > 0n),
  };
}

export async function readPool(network: Network, poolId: string): Promise<PoolV2> {
  const { pool } = await network.ask(async () => {
    const pool = await PoolV2.load(network.blend, poolId);
    // The SDK reads a pool in two requests, and one node may be behind the other.
    const parts = [pool.metadata, ...pool.reserves.values()];
    return { pool, latestLedger: Math.min(...parts.map((part) => part.latestLedger)) };
  });
  return pool;
}

interface Terms {
  collateral: Omit<Collateral, "amount">;
  debt: Omit<Holding, "amount">;
}

/**
 * What the pool makes of one token, lent and owed. The price does not come from the
 * SDK's loadOracle, because that cannot tell when a node answers with an old one.
 */
export async function readTerms(network: Network, pool: PoolV2, asset: string): Promise<Terms> {
  const answer = await readContract(network, pool.metadata.oracle, "lastprice", [list(symbol("Stellar"), address(asset))]);
  const { price } = (answer ?? { price: 0n }) as { price: bigint };
  if (price <= 0n) throw new Error(`The pool's oracle has no price for ${asset}.`);
  const reserve = pool.reserves.get(asset)!;
  const { decimals, c_factor, l_factor, enabled, supply_cap } = reserve.config as ReserveConfigV2;
  const common = { asset, symbol: short(asset), decimals, price };
  // Interest moves both limits a little before our call lands, so we stay a ten-thousandth away from them.
  const most = (limit: bigint) => (limit * 9_999n) / 10_000n;
  const room = most(supply_cap) - reserve.totalSupply();
  return {
    collateral: {
      ...common,
      factor: BigInt(c_factor),
      canAdd: enabled && room > 0n ? room : 0n,
      canWithdraw: reserve.totalLiabilities() < most(reserve.totalSupply()),
    },
    debt: { ...common, factor: BigInt(l_factor) },
  };
}

export function auctionKey(pool: string, user: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(pool).toScAddress(),
      key: list(symbol("Auction"), struct({ auct_type: u32(0), user: address(user) })),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
}

export function requestsToScVal(requests: Request[]): xdr.ScVal {
  return list(
    ...requests.map((r) =>
      struct({ address: address(r.address), amount: i128(r.amount), request_type: u32(r.request_type) }),
    ),
  );
}

export function short(id: string): string {
  return `${id.slice(0, 4)}…${id.slice(-4)}`;
}
