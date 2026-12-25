/**
 * A Stellar ledger in memory. It checks what a real one checks about our
 * transactions: sequence numbers, time bounds, signatures, nonces, footprints and
 * contract interfaces. Fees and resource limits are left out.
 */

import {
  Address,
  Asset,
  Keypair,
  Networks,
  type OperationRecord,
  SorobanDataBuilder,
  type Transaction,
  hash,
  xdr,
} from "@stellar/stellar-sdk";
import { type Env, type Storage, contracts } from "./contracts.ts";
import { type Code, Mismatch, type Named, codeWithHash, errorNumber, readArguments, writeArguments, writeResult } from "./interfaces.ts";

export type State = ReadonlyMap<string, unknown>;

/** What a node knows at one moment. */
export interface View {
  sequence: number;
  /** Seconds since 1970. */
  closeTime: number;
  state: State;
}

export interface Landed {
  ledger: number;
  closeTime: number;
  envelope: string;
  value?: xdr.ScVal;
  failure?: Failure;
  /** It failed because it used more than it had paid for, and not in a contract. */
  ranOut?: boolean;
}

export interface Simulation {
  value: xdr.ScVal;
  auth: xdr.SorobanAuthorizationEntry[];
  resources: xdr.SorobanTransactionData;
}

/** The host's own way to stop a transaction. The newest line of the log comes first. */
export class Failure extends Error {
  readonly error: xdr.ScError;
  readonly log: xdr.ScVal[][];

  constructor(error: xdr.ScError, log: xdr.ScVal[][] = []) {
    super(describe(xdr.ScVal.scvError(error)));
    this.error = error;
    this.log = log;
  }

  /**
   * The text in the answer to a simulation, as the test network's RPC server 30.0.1 gave
   * it on 26 December 2026. The reason is not in it: that is in the events.
   */
  report(): string {
    return `HostError: ${describe(xdr.ScVal.scvError(this.error))}`;
  }

  /** The log, oldest first. It comes with a failed simulation and with a transaction that failed on the ledger. */
  events(): xdr.DiagnosticEvent[] {
    return this.log.toReversed().map((data) => {
      const topics = [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(this.error)];
      const body = xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data: xdr.ScVal.scvVec(data) }));
      const type = xdr.ContractEventType.diagnostic;
      const event = new xdr.ContractEvent({ ext: xdr.ExtensionPoint.v0(), contractId: null, type, body });
      return new xdr.DiagnosticEvent({ inSuccessfulContractCall: false, event });
    });
  }
}

function describe(value: xdr.ScVal): string {
  if (value.type === "scvString") return JSON.stringify(String(value.str));
  if (value.type === "scvAddress") return Address.fromScVal(value).toString();
  if (value.type !== "scvError") return value.type;
  const { error } = value;
  const [kind, code] = [error.type.slice("sce".length), error.type === "sceContract" ? `#${error.contractCode}` : error.code.name.slice("scec".length)];
  return `Error(${kind}, ${code})`;
}

const { ScError, ScErrorCode, ScVal } = xdr;
const NETWORK_ID = hash(new TextEncoder().encode(Networks.TESTNET));
export const XLM = Asset.native().contractId(Networks.TESTNET);
const START_BALANCE = 10_000n * 10_000_000n;

export class Ledger {
  now: View;
  /** The moment before the last ledger that carried a transaction, for nodes that lag. */
  before: View;
  landed = new Map<string, Landed>();
  /** Every operation that worked, in order, such as "pool.submit". */
  applied: string[] = [];
  /** Calls that did not fit a contract's interface. */
  readonly mismatches: string[] = [];
  private readonly ledgerMs: number;
  private nextClose: number;
  private waiting: Transaction[] = [];
  private newAccounts: string[] = [];

  constructor(ledgerMs = 5_000) {
    this.ledgerMs = ledgerMs;
    this.nextClose = Date.now() + ledgerMs;
    const state = new Map([[`contract ${XLM}`, { code: "token" }]]);
    this.now = this.before = { sequence: 1_000, closeTime: Math.floor(Date.now() / 1000), state };
  }

  /** The same ledger, to go on from here more than once. Nothing may be on its way. */
  copy(): Ledger {
    const { now, before, landed, applied } = this;
    return Object.assign(new Ledger(this.ledgerMs), { now, before, landed: new Map(landed), applied: [...applied] });
  }

  /** Closes the ledgers that were due by now. */
  catchUp(): void {
    for (; Date.now() >= this.nextClose; this.nextClose += this.ledgerMs) this.close(Math.floor(this.nextClose / 1000));
  }

  fund(account: string): void {
    this.newAccounts.push(account);
  }

  /** Changes one entry outside of any transaction. */
  edit(key: string, value: unknown): void {
    this.now = { ...this.now, state: new Map(this.now.state).set(key, value) };
  }

  isWaiting(id: string): boolean {
    return this.waiting.some((transaction) => idOf(transaction) === id);
  }

  sourceIsBusy({ source }: Transaction): boolean {
    return this.waiting.some((transaction) => transaction.source === source);
  }

  /** Takes a transaction for the next ledger, or says why not. */
  accept(transaction: Transaction, view: View): xdr.TransactionResultResult | undefined {
    const { TransactionResultResult } = xdr;
    const isCall = transaction.operations.some((operation) => operation.type === "invokeHostFunction");
    const objection = this.objection(transaction, view)
      ?? (isSigned(transaction) ? undefined : TransactionResultResult.txBadAuth())
      ?? (isCall && !resourcesOf(transaction) ? TransactionResultResult.txSorobanInvalid() : undefined);
    if (!objection) this.waiting.push(transaction);
    return objection;
  }

  /** Runs a contract call without keeping anything. Signatures are checked if there are any. */
  simulate(transaction: Transaction, view: View): Simulation {
    const run = new Run(this, transaction, view);
    const value = run.perform(transaction.operations[0]!);
    const resources = new SorobanDataBuilder().setResourceFee(100_000).setReadWrite(run.nonces).build();
    return { value, auth: run.sourceEntry(), resources };
  }

  /** What can still change while a transaction waits. */
  private objection(transaction: Transaction, { closeTime, state }: View): xdr.TransactionResultResult | undefined {
    const { TransactionResultResult } = xdr;
    const account = state.get(`account ${transaction.source}`) as { sequence: bigint } | undefined;
    if (Number(transaction.timeBounds?.maxTime) < closeTime) return TransactionResultResult.txTooLate();
    if (!account) return TransactionResultResult.txNoAccount();
    return BigInt(transaction.sequence) === account.sequence + 1n ? undefined : TransactionResultResult.txBadSeq();
  }

  private close(closeTime: number): void {
    const batch = this.waiting.filter((transaction) => !this.objection(transaction, { ...this.now, closeTime }));
    const isBusy = batch.length > 0 || this.newAccounts.length > 0;
    if (isBusy) this.before = this.now;
    const sequence = this.now.sequence + 1;
    const state = new Map(this.now.state);
    for (const account of this.newAccounts) {
      state.set(`account ${account}`, { sequence: BigInt(sequence) << 32n });
      state.set(`${XLM} balance ${account}`, START_BALANCE);
    }
    this.now = { sequence, closeTime, state };
    this.waiting = [];
    this.newAccounts = [];
    batch.forEach((transaction) => this.apply(transaction));
  }

  private apply(transaction: Transaction): void {
    const state = new Map(this.now.state).set(`account ${transaction.source}`, { sequence: BigInt(transaction.sequence) });
    const { sequence: ledger, closeTime } = this.now;
    const landed: Landed = { ledger, closeTime, envelope: transaction.toXdr() };
    this.landed.set(idOf(transaction), landed);
    this.now = { ...this.now, state };
    const run = new Run(this, transaction, this.now, resourcesOf(transaction));
    try {
      const values = transaction.operations.map((operation) => run.perform(operation));
      landed.value = values.at(-1);
      this.now = { ...this.now, state: run.state };
      this.applied.push(...run.done);
    } catch (error) {
      if (!(error instanceof Failure)) throw error;
      landed.failure = error;
    }
  }
}

interface Frame {
  contract: string;
  name: string;
  args: xdr.ScVal[];
  caller?: string;
}

/** One transaction at work on its own copy of the ledger. */
class Run {
  readonly state: Map<string, unknown>;
  readonly nonces: xdr.LedgerKey[] = [];
  readonly done: string[] = [];
  private readonly ledger: Ledger;
  private readonly view: View;
  private readonly source: string;
  private readonly allowed: Set<string> | undefined;
  private auth: xdr.SorobanAuthorizationEntry[] = [];
  private root: xdr.SorobanAuthorizedFunction | undefined;
  private needsSource = false;

  /** Without `resources` this is a simulation, which finds out what a call touches. */
  constructor(ledger: Ledger, transaction: Transaction, view: View, resources?: xdr.SorobanTransactionData) {
    this.ledger = ledger;
    this.view = view;
    this.source = transaction.source;
    this.state = new Map(view.state);
    this.allowed = resources && new Set(resources.resources.footprint.readWrite.map((key) => key.toXdr("base64")));
  }

  perform(operation: OperationRecord): xdr.ScVal {
    const source = operation.source ?? this.source;
    if (operation.type === "changeTrust") {
      const token = (operation.line as Asset).contractId(Networks.TESTNET);
      this.state.set(`${token} balance ${source}`, this.state.get(`${token} balance ${source}`) ?? 0n);
    } else if (operation.type === "payment") {
      const balance = `${operation.asset.contractId(Networks.TESTNET)} balance ${operation.destination}`;
      const amount = BigInt(operation.amount.replace(".", ""));
      if (this.state.get(balance) === undefined) throw invalid("The receiver of a payment does not accept this asset.");
      this.state.set(balance, (this.state.get(balance) as bigint) + amount);
    } else if (operation.type === "invokeHostFunction") {
      this.auth = operation.auth ?? [];
      return this.performCall(operation.func);
    } else {
      throw new Error(`The stand-in does not know the operation ${operation.type}.`);
    }
    this.done.push(operation.type);
    return ScVal.scvVoid();
  }

  /** The authorization a simulation hands back when the source account has to agree. */
  sourceEntry(): xdr.SorobanAuthorizationEntry[] {
    if (!this.needsSource || !this.root || this.auth.length > 0) return [];
    const rootInvocation = new xdr.SorobanAuthorizedInvocation({ function: this.root, subInvocations: [] });
    const credentials = xdr.SorobanCredentials.sorobanCredentialsSourceAccount();
    return [new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation })];
  }

  private performCall(func: xdr.HostFunction): xdr.ScVal {
    const { SorobanAuthorizedFunction } = xdr;
    if (func.type === "hostFunctionTypeInvokeContract") {
      const { contractAddress, functionName, args } = func.invokeContract;
      const [contract, name] = [Address.fromScAddress(contractAddress).toString(), String(functionName)];
      this.root = SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(func.invokeContract);
      const code = this.codeOf(contract);
      const value = writeResult(code, name, this.run({ contract, name, args }));
      this.done.push(`${code}.${name}`);
      return value;
    }
    if (func.type === "hostFunctionTypeUploadContractWasm") {
      const hex = Buffer.from(hash(func.wasm)).toString("hex");
      this.state.set(`code ${hex}`, true);
      this.done.push(`upload ${codeWithHash(hex)}`);
      return ScVal.scvBytes(hash(func.wasm));
    }
    if (func.type === "hostFunctionTypeCreateContract") {
      const id = contractIdOf(func.createContract.contractIdPreimage);
      this.state.set(`contract ${id}`, { code: "token" });
      this.done.push("create token");
      return Address.fromString(id).toScVal();
    }
    const { contractIdPreimage, executable, constructorArgs } = func.createContractV2;
    if (executable.type !== "contractExecutableWasm") throw new Error("The stand-in only creates contracts from WASM.");
    this.root = SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(func.createContractV2);
    this.needsSource = true;
    const id = contractIdOf(contractIdPreimage);
    this.done.push(`create ${this.create(executable.wasmHash.toString(), id, constructorArgs)}`);
    return Address.fromString(id).toScVal();
  }

  private create(wasmHash: string, id: string, args: xdr.ScVal[]): Code {
    const code = codeWithHash(wasmHash);
    if (!code || !this.state.has(`code ${wasmHash}`)) throw invalid(`No code with the hash ${wasmHash} was uploaded.`);
    if (this.state.has(`contract ${id}`)) throw new Failure(ScError.sceStorage(ScErrorCode.scecExistingValue));
    this.state.set(`contract ${id}`, { code, wasmHash });
    if (contracts[code].__constructor || args.length > 0) this.run({ contract: id, name: "__constructor", args });
    return code;
  }

  private codeOf(contract: string): Code {
    const found = this.state.get(`contract ${contract}`) as { code: Code } | undefined;
    if (!found) throw new Failure(ScError.sceStorage(ScErrorCode.scecMissingValue), [[text(`There is no contract ${contract}.`)]]);
    return found.code;
  }

  private run(frame: Frame): unknown {
    const code = this.codeOf(frame.contract);
    let args: Named;
    try {
      args = readArguments(code, frame.name, frame.args);
    } catch (error) {
      if (!(error instanceof Mismatch)) throw error;
      this.ledger.mismatches.push(error.message);
      throw invalid(error.message);
    }
    const work = contracts[code][frame.name];
    if (!work) throw new Error(`The stand-in has no model of ${code}.${frame.name}.`);
    return work(this.env(frame, code), args as never);
  }

  private env(frame: Frame, code: Code): Env {
    const { contract: self } = frame;
    return {
      ...storageOf(self, this.state, this.view),
      set: (key, value) => void this.state.set(`${self} ${key}`, value),
      requireAuth: (who) => this.requireAuth(who, frame),
      requireAuthForArgs: (who, args) => this.requireAuth(who, { ...frame, args }),
      call: (contract, name, args) =>
        this.run({ contract, name, args: writeArguments(this.codeOf(contract), name, args), caller: self }),
      deploy: (wasmHash, id, args) => {
        const code = codeWithHash(wasmHash);
        this.create(wasmHash, id, code ? writeArguments(code, "__constructor", args) : []);
      },
      refuse: (name) => {
        const error = ScError.sceContract(errorNumber(code, name));
        throw new Failure(error, [[text("failing with contract error")]]);
      },
    };
  }

  private requireAuth(who: string, frame: Frame): void {
    if (who === frame.caller) return;
    const isRecording = !this.allowed && this.auth.length === 0;
    const bySource = this.auth.some((entry) => entry.credentials.type === "sorobanCredentialsSourceAccount");
    if (who === this.source && (isRecording || bySource)) {
      this.needsSource = true;
      return;
    }
    const entry = this.auth.find((candidate) => covers(candidate, who, frame));
    if (entry?.credentials.type !== "sorobanCredentialsAddress") throw unauthorized("Unauthorized function call for address", who);
    const { address: signed } = entry.credentials;
    if (signed.signatureExpirationLedger < this.view.sequence) throw unauthorized("signature has expired", who);
    this.authenticate(who, signed, entry.rootInvocation, frame);
    this.useNonce(who, signed.nonce);
  }

  private authenticate(who: string, signed: xdr.SorobanAddressCredentials, invocation: xdr.SorobanAuthorizedInvocation, frame: Frame): void {
    const payload = payloadOf(signed, invocation);
    if (!who.startsWith("C")) {
      if (!isSignature(who, payload, signed.signature)) throw unauthorized("signature verification failed", who);
      return;
    }
    const context = ScVal.scvVec([ScVal.scvSymbol("Contract"), contextOf(frame)]);
    try {
      this.run({ contract: who, name: "__check_auth", args: [ScVal.scvBytes(payload), signed.signature, ScVal.scvVec([context])] });
    } catch (error) {
      if (!(error instanceof Failure) || error.error.type === "sceStorage") throw error;
      const why = [text("failed account authentication with error"), Address.fromString(who).toScVal(), ScVal.scvError(error.error)];
      throw new Failure(ScError.sceAuth(ScErrorCode.scecInvalidAction), [why, ...error.log]);
    }
  }

  private useNonce(who: string, nonce: bigint): void {
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(who).toScAddress(),
        key: ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
        durability: xdr.ContractDataDurability.temporary,
      }),
    );
    if (this.allowed && !this.allowed.has(key.toXdr("base64"))) {
      const why = text("trying to access contract data key outside of the footprint");
      throw new Failure(ScError.sceStorage(ScErrorCode.scecExceededLimit), [[why]]);
    }
    if (this.state.has(`nonce ${who} ${nonce}`)) throw unauthorized("nonce already exists for address", who);
    this.state.set(`nonce ${who} ${nonce}`, true);
    this.nonces.push(key);
  }
}

export function storageOf(self: string, state: State, { sequence, closeTime }: View): Storage {
  return { self, ledger: sequence, time: closeTime, get: <T>(key: string) => state.get(`${self} ${key}`) as T | undefined };
}

export const idOf = (transaction: Transaction): string => Buffer.from(transaction.hash()).toString("hex");

function resourcesOf(transaction: Transaction): xdr.SorobanTransactionData | undefined {
  const envelope = transaction.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") return undefined;
  const { ext } = envelope.value.tx;
  return ext.type === "sorobanData" ? ext.value : undefined;
}

function isSigned(transaction: Transaction): boolean {
  const signers = new Set([transaction.source, ...transaction.operations.map((o) => o.source ?? transaction.source)]);
  return [...signers].every((id) => {
    const key = Keypair.fromPublicKey(id);
    return transaction.signatures.some((s) => key.verify(transaction.hash(), s.signature.value));
  });
}

function contractIdOf(contractIdPreimage: xdr.ContractIdPreimage): string {
  const preimage = new xdr.HashIdPreimageContractId({ networkId: NETWORK_ID, contractIdPreimage });
  return Address.contract(hash(xdr.HashIdPreimage.envelopeTypeContractId(preimage).toXdr())).toString();
}

function covers({ credentials, rootInvocation }: xdr.SorobanAuthorizationEntry, who: string, frame: Frame): boolean {
  if (credentials.type !== "sorobanCredentialsAddress") return false;
  if (Address.fromScAddress(credentials.address.address).toString() !== who) return false;
  const { function: signed } = rootInvocation;
  if (signed.type !== "sorobanAuthorizedFunctionTypeContractFn") return false;
  const { contractAddress, functionName, args } = signed.contractFn;
  const sameCall = Address.fromScAddress(contractAddress).toString() === frame.contract && String(functionName) === frame.name;
  return sameCall && ScVal.scvVec(args).toXdr("base64") === ScVal.scvVec(frame.args).toXdr("base64");
}

function payloadOf(signed: xdr.SorobanAddressCredentials, invocation: xdr.SorobanAuthorizedInvocation): Uint8Array {
  const { nonce, signatureExpirationLedger } = signed;
  const preimage = new xdr.HashIdPreimageSorobanAuthorization({ networkId: NETWORK_ID, nonce, signatureExpirationLedger, invocation });
  return hash(xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(preimage).toXdr());
}

/** An ordinary account signs with a list that holds one public key and one signature. */
function isSignature(who: string, payload: Uint8Array, signature: xdr.ScVal): boolean {
  const [first] = signature.type === "scvVec" ? (signature.vec ?? []) : [];
  const fields = first?.type === "scvMap" ? (first.map ?? []).map(({ val }) => (val.type === "scvBytes" ? val.bytes.value : new Uint8Array())) : [];
  const [publicKey, bytes] = fields;
  const key = Keypair.fromPublicKey(who);
  return Boolean(publicKey && bytes) && Buffer.compare(publicKey!, key.rawPublicKey()) === 0 && key.verify(payload, bytes!);
}

function contextOf({ contract, name, args }: Frame): xdr.ScVal {
  const fields = { args: ScVal.scvVec(args), contract: Address.fromString(contract).toScVal(), fn_name: ScVal.scvSymbol(name) };
  return ScVal.scvMap(Object.entries(fields).map(([key, val]) => new xdr.ScMapEntry({ key: ScVal.scvSymbol(key), val })));
}

const text = (value: string): xdr.ScVal => ScVal.scvString(value);

function unauthorized(why: string, who: string): Failure {
  return new Failure(ScError.sceAuth(ScErrorCode.scecInvalidAction), [[text(why), Address.fromString(who).toScVal()]]);
}

function invalid(why: string): Failure {
  return new Failure(ScError.sceValue(ScErrorCode.scecInvalidInput), [[text(why)]]);
}
