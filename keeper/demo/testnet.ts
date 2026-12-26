/** Gets transactions onto Stellar's test network, for the scripts and for the web page. */

import {
  Address,
  type Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  hash,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { type CallToAuthorize, freshNonces } from "../src/authorize.ts";
import { messageOf } from "../src/errors.ts";
import { Network } from "../src/network.ts";
import {
  type Outbox,
  type Outcome,
  type Passes,
  type Refused,
  type Trouble,
  build,
  dispatch,
  isOpen,
  isSent,
  send,
  settle,
  signedCall,
  simulate,
} from "../src/send.ts";
import { TESTNET_RPC } from "../src/settings.ts";

const ATTEMPTS = 3;
/** Three pauses are as long as a ledger, so every server has the last transaction by then. */
const PAUSES_BETWEEN = 3;
/** A little less than the network allows. With five seconds for a ledger it is 173 days. */
const LIVE_FOR_LEDGERS = 3_000_000;

export type Call = Pick<CallToAuthorize, "contract" | "functionName" | "args">;

/** A smart account's rule, and the key that signs under it. */
export interface Signing {
  account: string;
  ruleId: number;
  signer: Keypair;
}

export const testNetwork = (url = TESTNET_RPC): Network => new Network(url, Networks.TESTNET);

export class Testnet {
  readonly network: Network;
  /** Remembers a transaction that may still land. Use one outbox for one transaction. */
  readonly outbox: Outbox;
  /** Hash of the last transaction that went through. */
  lastHash = "";

  constructor(network: Network, outbox: Outbox = {}) {
    this.network = network;
    this.outbox = outbox;
  }

  /**
   * Repeats `attempt` until its transaction ended as wanted. It looks for an earlier
   * transaction first, and lets a new one be built only when the last one has ended.
   */
  async land<T extends Outcome>(name: string, attempt: () => Promise<Outcome>, isWanted: (outcome: Outcome) => outcome is T): Promise<T> {
    for (let left = ATTEMPTS; ; left--) {
      const outcome = (await settle(this.network, this.outbox)) ?? (await attempt());
      if (isWanted(outcome)) {
        this.lastHash = outcome.hash ?? "";
        return outcome;
      }
      if (outcome.status === "sent") throw new Error(`"${name}" went through and must not have: ${outcome.hash}`);
      const isKnown = outcome.status === "refused" || outcome.fate !== "unknown";
      const hasEnded = outcome.hash !== undefined && !isOpen(outcome) && isKnown;
      if (!hasEnded || left === 1) throw new Error(`Stopped at "${name}": ${outcome.error}`);
      for (let paused = 0; paused < PAUSES_BETWEEN; paused++) await this.network.pause();
    }
  }

  /** The result is in plain JavaScript values. */
  async send(source: Keypair, operation: () => xdr.Operation | Promise<xdr.Operation>, name: string): Promise<unknown> {
    const attempt = () => send(this.network, source, operation(), this.outbox);
    const { value } = await this.land(name, attempt, isSent);
    return value && scValToNative(value);
  }

  /** Operations that are not contract calls, such as payments. They cannot be simulated. */
  async sendClassic(source: Keypair, operations: xdr.Operation[], signers: Keypair[], name: string): Promise<void> {
    const attempt = async () => {
      const transaction = await build(this.network, source.publicKey(), operations);
      transaction.sign(...signers);
      return dispatch(this.network, transaction, this.outbox);
    };
    await this.land(name, attempt, isSent);
  }

  /** An ordinary call, signed by an ordinary key. */
  invoke(source: Keypair, contract: string, functionName: string, args: xdr.ScVal[]): Promise<unknown> {
    return this.send(source, () => Operation.invokeContractFunction({ contract, function: functionName, args }), functionName);
  }

  /** A call by a smart account. */
  invokeAs(signing: Signing, call: Call): Promise<unknown> {
    return this.send(signing.signer, () => this.signed(signing, call), call.functionName);
  }

  /** What the network says to a call, without sending it. */
  simulateAs(signing: Signing, call: Call): Promise<Passes | Refused | Trouble> {
    return simulate(this.network, signing.signer.publicKey(), this.signed(signing, call));
  }

  /**
   * Puts a call on the ledger that the simulation would stop. It travels with the
   * footprint and the resources of a call that passes. The footprint names the
   * nonces, so both calls are signed with the same ones.
   */
  async sendUnchecked(signing: Signing, unchecked: Call, passing: Call): Promise<Outcome> {
    const nonces = freshNonces();
    const simulated = await simulate(this.network, signing.signer.publicKey(), this.signed(signing, passing, nonces));
    if (simulated.status !== "passes") return simulated;
    const transaction = TransactionBuilder.cloneFrom(simulated.transaction, { sorobanData: simulated.resources })
      .clearOperations()
      .addOperation(await this.signed(signing, unchecked, nonces))
      .build();
    transaction.sign(signing.signer);
    return dispatch(this.network, transaction, this.outbox);
  }

  /** Creates a contract from uploaded code, which is known by its hash. */
  async deploy(source: Keypair, codeHash: string, constructorArgs: xdr.ScVal[], salt = randomSalt()): Promise<string> {
    const deployer = Address.fromString(source.publicKey());
    const operation = () => Operation.createCustomContract({ address: deployer, wasmHash: fromHex(codeHash), salt, constructorArgs });
    return (await this.send(source, operation, "deploy")) as string;
  }

  /** Pays for these ledger entries to stay live. They need no permission from their contracts. */
  async keepLive(source: Keypair, keys: xdr.LedgerKey[]): Promise<void> {
    const sorobanData = new SorobanDataBuilder().setReadOnly(keys).build();
    const attempt = async () => {
      const plain = await build(this.network, source.publicKey(), [Operation.extendFootprintTtl({ extendTo: LIVE_FOR_LEDGERS })]);
      const draft = TransactionBuilder.cloneFrom(plain, { sorobanData }).build();
      const transaction = await this.network.server.prepareTransaction(draft);
      transaction.sign(source);
      return dispatch(this.network, transaction, this.outbox);
    };
    await this.land("keeping the contracts live", attempt, isSent);
  }

  /** Friendbot often answers before the node has seen the new account, so this looks more than once. */
  async fund(id: string): Promise<void> {
    let why = "";
    for (let asked = 0; asked < ATTEMPTS; asked++) {
      try {
        await this.network.server.fundAddress(id);
      } catch (error) {
        why = messageOf(error);
      }
      for (let looked = 0; looked < 10; looked++) {
        if (await this.network.sequence(id)) return;
        await this.network.pause();
      }
    }
    throw new Error(`Friendbot gave ${id} no test XLM: ${why}`);
  }

  private signed({ account, ruleId, signer }: Signing, call: Call, nonces?: [bigint, bigint]): Promise<xdr.Operation> {
    return signedCall(this.network, { account, ruleId, ...call }, signer, nonces);
  }
}

export const fromHex = (hex: string): Uint8Array<ArrayBuffer> => Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));

export function randomSalt(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** The address a contract gets when this key deploys it with this salt. */
export function contractId(deployer: Keypair, salt: Uint8Array): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(new TextEncoder().encode(Networks.TESTNET)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployer.publicKey()).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return Address.contract(hash(preimage.toXDR())).toString();
}
