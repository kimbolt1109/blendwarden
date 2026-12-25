/**
 * The stand-in for the test network, as a server on this computer. It speaks the
 * RPC methods this project uses, hands out test XLM like friendbot, and answers the
 * Horizon lookup of `npm run verify`. Tests can make any request go wrong.
 */

import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { Address, Keypair, Networks, StrKey, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { poolEntry, poolInstance } from "./contracts.ts";
import { Failure, type Landed, Ledger, type View, XLM, idOf, storageOf } from "./ledger.ts";

/**
 * What goes wrong with a request: it never arrives, it is handled but the answer gets
 * lost, a node that lags answers it, or the node gives this other answer.
 */
export type Mishap = "unreached" | "unanswered" | "behind" | Record<string, unknown>;

/** Called for every request, with how often its method was called since the fault was set. */
export type Fault = (method: string, nth: number) => Mishap | undefined;

/** Each RPC method uses one of these. */
interface Params {
  keys: string[];
  transaction: string;
  hash: string;
}

export class StandIn {
  readonly ledger: Ledger;
  url = "";
  /** False for a node that does not say why a transaction failed on the ledger. */
  givesReasons = true;
  private fault: Fault = () => undefined;
  private counts = new Map<string, number>();
  private readonly server = createServer((request, response) => void this.serve(request, response));

  private constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  static async start(ledger = new Ledger()): Promise<StandIn> {
    const standIn = new StandIn(ledger);
    await new Promise<void>((ready) => standIn.server.listen(0, "127.0.0.1", ready));
    standIn.url = `http://127.0.0.1:${(standIn.server.address() as AddressInfo).port}`;
    return standIn;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  breakWith(fault: Fault): void {
    this.fault = fault;
    this.counts.clear();
  }

  private async serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.url);
    const body = await text(request);
    const call = body ? (JSON.parse(body) as { method: string; params: Params }) : undefined;
    const method = call?.method ?? url.pathname.split("/")[1]!;
    const nth = (this.counts.get(method) ?? 0) + 1;
    this.counts.set(method, nth);
    const mishap = this.fault(method, nth);
    if (mishap === "unreached") return void request.socket.destroy();

    this.ledger.catchUp();
    const view = mishap === "behind" ? this.ledger.before : this.ledger.now;
    const usual = () => (call ? this.tryToAnswer(method, call.params, view) : this.answerPage(url));
    const answer = typeof mishap === "object" ? { result: mishap } : usual();
    if (mishap === "unanswered") return void request.socket.destroy();

    response.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(answer ?? { status: 404 }));
  }

  /** Friendbot and Horizon. */
  private answerPage({ pathname, searchParams }: URL): object | undefined {
    const [, page, hash] = pathname.split("/");
    if (page === "transactions") return this.lookUp(hash!);
    if (page !== "friendbot") return undefined;
    this.ledger.fund(searchParams.get("addr")!);
    return { successful: true, hash: "0".repeat(64) };
  }

  private tryToAnswer(method: string, params: Params, view: View): object {
    try {
      return { result: this.answer(method, params, view) };
    } catch (error) {
      return { error: { code: -32603, message: `The stand-in itself has a fault. ${(error as Error).stack}` } };
    }
  }

  private answer(method: string, params: Params, view: View): object {
    const { sequence: latestLedger, closeTime } = view;
    const latest = { latestLedger, latestLedgerCloseTime: String(closeTime) };
    const oldest = { oldestLedger: 1, oldestLedgerCloseTime: "0" };
    switch (method) {
      case "getNetwork":
        return { friendbotUrl: `${this.url}/friendbot`, passphrase: Networks.TESTNET, protocolVersion: 25 };
      case "getHealth":
        return { status: "healthy", latestLedger, oldestLedger: 1, ledgerRetentionWindow: 120_960 };
      case "getLedgerEntries":
        return { latestLedger, entries: this.entries(params.keys, view) };
      case "simulateTransaction":
        return { latestLedger, ...this.simulate(read(params.transaction), view) };
      case "sendTransaction":
        return { ...latest, ...this.receive(read(params.transaction), view) };
      case "getTransaction":
        return { ...latest, ...oldest, ...this.progressOf(params.hash, view) };
      default:
        throw new Error(`The stand-in does not know the method ${method}.`);
    }
  }

  private entries(keys: string[], view: View): object[] {
    return keys.flatMap((key) => {
      const data = entryOf(xdr.LedgerKey.fromXdr(key, "base64"), view);
      return data ? [{ key, xdr: data.toXdr("base64"), lastModifiedLedgerSeq: view.sequence }] : [];
    });
  }

  private simulate(transaction: Transaction, view: View): object {
    try {
      const { value, auth, resources } = this.ledger.simulate(transaction, view);
      const results = [{ xdr: value.toXdr("base64"), auth: auth.map((entry) => entry.toXdr("base64")) }];
      return { transactionData: resources.toXdr("base64"), minResourceFee: "100000", events: [], results };
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      return { error: error.report(), events: encoded(error.events()) };
    }
  }

  private receive(transaction: Transaction, view: View): object {
    const hash = idOf(transaction);
    if (this.ledger.isWaiting(hash)) return { status: "DUPLICATE", hash };
    if (this.ledger.sourceIsBusy(transaction)) return { status: "TRY_AGAIN_LATER", hash };
    const objection = this.ledger.accept(transaction, view);
    return objection ? { status: "ERROR", hash, errorResultXdr: resultOf(objection) } : { status: "PENDING", hash };
  }

  private progressOf(hash: string, view: View): object {
    const found = this.ledger.landed.get(hash);
    if (!found || found.ledger > view.sequence) return { status: "NOT_FOUND" };
    const { ledger, closeTime, envelope, failure } = found;
    const reasons = failure && this.givesReasons ? { diagnosticEventsXdr: encoded(failure.events()) } : {};
    return {
      status: failure ? "FAILED" : "SUCCESS",
      ledger,
      createdAt: String(closeTime),
      applicationOrder: 1,
      feeBump: false,
      envelopeXdr: envelope,
      resultXdr: outcomeOf(found),
      resultMetaXdr: metaOf(found),
      ...reasons,
    };
  }

  private lookUp(hash: string): object | undefined {
    const found = this.ledger.landed.get(hash);
    return found && { hash, ledger: found.ledger, successful: !found.failure, envelope_xdr: found.envelope, result_xdr: outcomeOf(found) };
  }
}

const read = (envelope: string): Transaction => TransactionBuilder.fromXdr(envelope, Networks.TESTNET) as Transaction;
const encoded = (events: xdr.DiagnosticEvent[]): string[] => events.map((event) => event.toXdr("base64"));

function entryOf(key: xdr.LedgerKey, view: View): xdr.LedgerEntryData | undefined {
  if (key.type === "account") {
    const id = StrKey.encodeEd25519PublicKey(key.account.accountId.value.value);
    const account = view.state.get(`account ${id}`) as { sequence: bigint } | undefined;
    return account && accountEntry(id, account.sequence, (view.state.get(`${XLM} balance ${id}`) as bigint | undefined) ?? 0n);
  }
  if (key.type !== "contractData") return undefined;
  const { contract, key: name, durability } = key.contractData;
  const id = Address.fromScAddress(contract).toString();
  const found = view.state.get(`contract ${id}`) as { code: string; wasmHash?: string } | undefined;
  if (!found) return undefined;
  const pool = found.code === "pool" ? storageOf(id, view.state, view) : undefined;
  const isInstance = name.type === "scvLedgerKeyContractInstance";
  const val = isInstance ? instanceOf(found.wasmHash, pool ? poolInstance(pool) : {}) : pool && poolEntry(pool, name);
  return val && xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ext: xdr.ExtensionPoint.v0(), contract, key: name, durability, val }));
}

function accountEntry(id: string, seqNum: bigint, balance: bigint): xdr.LedgerEntryData {
  return xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: Keypair.fromPublicKey(id).xdrAccountId(),
      balance,
      seqNum,
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: new Uint8Array(4),
      signers: [],
      ext: xdr.AccountEntryExt.v0(),
    }),
  );
}

function instanceOf(wasmHash: string | undefined, storage: Record<string, xdr.ScVal>): xdr.ScVal {
  const { ContractExecutable, ScContractInstance, ScMapEntry, ScVal } = xdr;
  const executable = wasmHash
    ? ContractExecutable.contractExecutableWasm(wasmHash)
    : ContractExecutable.contractExecutableStellarAsset();
  const entries = Object.entries(storage).map(([key, val]) => new ScMapEntry({ key: ScVal.scvSymbol(key), val }));
  return ScVal.scvContractInstance(new ScContractInstance({ executable, storage: entries }));
}

function outcomeOf({ failure, ranOut }: Landed): string {
  const { InvokeHostFunctionResult, OperationResult, OperationResultTr, TransactionResultResult } = xdr;
  if (!failure) return resultOf(TransactionResultResult.txSuccess([]));
  const result = ranOut ? InvokeHostFunctionResult.invokeHostFunctionResourceLimitExceeded() : InvokeHostFunctionResult.invokeHostFunctionTrapped();
  return resultOf(TransactionResultResult.txFailed([OperationResult.opInner(OperationResultTr.invokeHostFunction(result))]));
}

function resultOf(result: xdr.TransactionResultResult): string {
  return new xdr.TransactionResult({ feeCharged: 100n, result, ext: xdr.TransactionResultExt.v0() }).toXdr("base64");
}

function metaOf({ value }: Landed): string {
  const ext = xdr.SorobanTransactionMetaExt.v0();
  const sorobanMeta = value ? new xdr.SorobanTransactionMetaV2({ ext, returnValue: value }) : null;
  const empty = { txChangesBefore: [], operations: [], txChangesAfter: [], events: [], diagnosticEvents: [] };
  return xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ext: xdr.ExtensionPoint.v0(), ...empty, sorobanMeta })).toXdr("base64");
}
