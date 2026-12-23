/** Sends transactions to Stellar's test network and stops at the first one that fails. */

import { Address, type Keypair, Networks, Operation, TransactionBuilder, hash, rpc, xdr } from "@stellar/stellar-sdk";
import type { CallToAuthorize } from "../src/authorize.ts";
import { type Refused, type SendResult, type Simulated, signedCall, simulate, simulateAndSend } from "../src/send.ts";

export type Call = Pick<CallToAuthorize, "contract" | "functionName" | "args">;

export class Testnet {
  readonly server: rpc.Server;
  readonly url: string;
  /** Hash of the last transaction that went through. */
  lastHash = "";

  constructor(url = "https://soroban-testnet.stellar.org") {
    this.url = url;
    this.server = new rpc.Server(url);
  }

  async send(source: Keypair, operation: xdr.Operation, name: string): Promise<xdr.ScVal> {
    const result = await simulateAndSend(this.server, source, operation, Networks.TESTNET);
    if (result.status === "refused") throw new Error(`Failed at ${name}: ${result.error}`);
    this.lastHash = result.hash;
    return result.value ?? xdr.ScVal.scvVoid();
  }

  /** Operations that are not contract calls, such as payments. They cannot be simulated. */
  async sendClassic(source: Keypair, operations: xdr.Operation[], signers: Keypair[]): Promise<void> {
    const account = await this.server.getAccount(source.publicKey());
    const builder = new TransactionBuilder(account, { fee: "10000", networkPassphrase: Networks.TESTNET }).setTimeout(120);
    operations.forEach((operation) => builder.addOperation(operation));
    const transaction = builder.build();
    transaction.sign(...signers);
    const sent = await this.server.sendTransaction(transaction);
    const { status } = await this.server.pollTransaction(sent.hash, { attempts: 30 });
    if (status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`Transaction ${sent.hash} ended as ${status}.`);
    this.lastHash = sent.hash;
  }

  /** An ordinary call, signed by an ordinary key. */
  invoke(source: Keypair, contract: string, functionName: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
    return this.send(source, Operation.invokeContractFunction({ contract, function: functionName, args }), functionName);
  }

  /** A call by a smart account, signed under one of its rules. */
  async invokeAs(account: string, ruleId: number, signer: Keypair, call: Call): Promise<xdr.ScVal> {
    return this.send(signer, await this.signed(account, ruleId, signer, call), call.functionName);
  }

  async trySend(account: string, ruleId: number, signer: Keypair, call: Call): Promise<SendResult> {
    return simulateAndSend(this.server, signer, await this.signed(account, ruleId, signer, call), Networks.TESTNET);
  }

  async trySimulate(account: string, ruleId: number, signer: Keypair, call: Call): Promise<Simulated | Refused> {
    return simulate(this.server, signer.publicKey(), await this.signed(account, ruleId, signer, call), Networks.TESTNET);
  }

  async deploy(source: Keypair, wasmHash: Uint8Array, constructorArgs: xdr.ScVal[], salt = randomSalt()): Promise<string> {
    const address = Address.fromString(source.publicKey());
    await this.send(source, Operation.createCustomContract({ address, wasmHash, salt, constructorArgs }), "deploy");
    return contractId(source, salt);
  }

  private signed(account: string, ruleId: number, signer: Keypair, { contract, functionName, args }: Call): Promise<xdr.Operation> {
    return signedCall(this.server, { account, ruleId, contract, functionName, args }, signer, Networks.TESTNET);
  }
}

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
