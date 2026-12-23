/** Reads the pool and sends the keeper's calls. */

import { PoolV2 } from "@blend-capital/blend-sdk";
import {
  Account,
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { Budget, Holding, Request, Snapshot } from "./plan.ts";
import { address, i128, list, struct, symbol, u32 } from "./scval.ts";
import { type SendResult, explain, signedCall, simulateAndSend } from "./send.ts";

export interface Target {
  rpcUrl: string;
  networkPassphrase: string;
  pool: string;
  account: string;
  guard: string;
  ruleId: number;
}

export class Chain {
  private readonly server: rpc.Server;
  private readonly target: Target;
  private readonly keeper: Keypair;

  constructor(target: Target, keeper: Keypair) {
    this.target = target;
    this.keeper = keeper;
    this.server = new rpc.Server(target.rpcUrl);
  }

  async snapshot(): Promise<Snapshot & { ledger: number }> {
    const { pool, account, rpcUrl, networkPassphrase } = this.target;
    const [loan, auctionOpen, caps] = await Promise.all([
      readLoan({ rpc: rpcUrl, passphrase: networkPassphrase }, pool, account),
      this.auctionOpen(),
      this.caps(),
    ]);
    const assets = Object.keys(caps);
    const budgets = await Promise.all(assets.map((asset) => this.budget(asset, caps[asset]!)));
    return {
      ...loan,
      account,
      auctionOpen,
      budgets: Object.fromEntries(assets.map((asset, i) => [asset, budgets[i]!])),
    };
  }

  /** Simulates the signed call, then sends exactly what was simulated. */
  async submit(requests: Request[]): Promise<SendResult> {
    const { pool, account, networkPassphrase, ruleId } = this.target;
    const self = address(account);
    const args = [self, self, self, requestsToScVal(requests)];
    const call = { account, ruleId, contract: pool, functionName: "submit_with_allowance", args };
    const operation = await signedCall(this.server, call, this.keeper, networkPassphrase);
    return simulateAndSend(this.server, this.keeper, operation, networkPassphrase);
  }

  /**
   * Blend keeps a running auction as a temporary ledger entry. Reading it
   * directly tells "no auction" apart from "the network did not answer".
   */
  private async auctionOpen(): Promise<boolean> {
    const { entries } = await this.server.getLedgerEntries(auctionKey(this.target.pool, this.target.account));
    return entries.length > 0;
  }

  private async caps(): Promise<Record<string, bigint>> {
    const { guard, account, ruleId } = this.target;
    const params = (await this.read(guard, "get_params", [
      address(account),
      u32(ruleId),
    ])) as { caps: Record<string, bigint> } | null;
    if (!params) throw new Error("BlendWarden is not installed on this account's rule.");
    return params.caps;
  }

  private async budget(asset: string, cap: bigint): Promise<Budget> {
    const owner = address(this.target.account);
    const spender = address(this.target.pool);
    const [balance, allowance] = await Promise.all([
      this.read(asset, "balance", [owner]),
      this.read(asset, "allowance", [owner, spender]),
    ]);
    return { balance: balance as bigint, allowance: allowance as bigint, cap };
  }

  private async read(contract: string, method: string, args: xdr.ScVal[]): Promise<unknown> {
    const { networkPassphrase } = this.target;
    const call = new TransactionBuilder(new Account(this.keeper.publicKey(), "0"), { fee: "100", networkPassphrase })
      .addOperation(new Contract(contract).call(method, ...args))
      .setTimeout(30)
      .build();
    const simulation = await this.server.simulateTransaction(call);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
      const why = rpc.Api.isSimulationError(simulation) ? explain(simulation.error) : "no result";
      throw new Error(`Could not read ${method} from ${short(contract)}: ${why}`);
    }
    return scValToNative(simulation.result.retval);
  }
}

export type Loan = Pick<Snapshot, "poolStatus" | "collateral" | "debt"> & { ledger: number };

/** One account's position in one pool, at the pool's own prices. */
export async function readLoan(network: { rpc: string; passphrase: string }, poolId: string, account: string): Promise<Loan> {
  const pool = await PoolV2.load(network, poolId);
  const [oracle, user] = await Promise.all([pool.loadOracle(), pool.loadUser(account)]);
  const collateral: Holding[] = [];
  const debt: Holding[] = [];
  for (const [asset, reserve] of pool.reserves) {
    const lent = user.getCollateral(reserve);
    const owed = user.getLiabilities(reserve);
    if (lent === 0n && owed === 0n) continue;
    const price = oracle.getPrice(asset);
    if (price === undefined) throw new Error(`The pool's oracle has no price for ${asset}.`);
    const common = { asset, symbol: short(asset), decimals: reserve.config.decimals, price };
    if (lent > 0n) collateral.push({ ...common, amount: lent, factor: BigInt(reserve.config.c_factor) });
    if (owed > 0n) debt.push({ ...common, amount: owed, factor: BigInt(reserve.config.l_factor) });
  }
  return { ledger: pool.metadata.latestLedger, poolStatus: pool.metadata.status, collateral, debt };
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
