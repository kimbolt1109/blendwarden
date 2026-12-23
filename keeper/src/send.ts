/** Simulates a transaction and, if that passes, sends exactly what was simulated. */

import { type Keypair, Operation, type Transaction, TransactionBuilder, rpc, type xdr } from "@stellar/stellar-sdk";
import { authorize, freshNonces, type CallToAuthorize } from "./authorize.ts";

const FEE = "1000000";
/** A signature is valid for about five minutes. */
const VALID_LEDGERS = 60;

export type Refused = { status: "refused"; hash?: string; error: string };
export type Simulated = { status: "passes"; transaction: Transaction };
export type SendResult = { status: "sent"; hash: string; ledger: number; value?: xdr.ScVal } | Refused;

/** A contract call by a smart account, signed by one key under one of the account's rules. */
export async function signedCall(
  server: rpc.Server,
  call: CallToAuthorize,
  signer: Keypair,
  networkPassphrase: string,
): Promise<xdr.Operation> {
  const { sequence } = await server.getLatestLedger();
  const auth = authorize(call, signer, {
    networkPassphrase,
    expirationLedger: sequence + VALID_LEDGERS,
    nonces: freshNonces(),
  });
  const { contract, functionName, args } = call;
  return Operation.invokeContractFunction({ contract, function: functionName, args, auth });
}

/** Asks the network what would happen. Signatures and policies are checked for real. */
export async function simulate(
  server: rpc.Server,
  source: string,
  operation: xdr.Operation,
  networkPassphrase: string,
): Promise<Simulated | Refused> {
  const draft = new TransactionBuilder(await server.getAccount(source), { fee: FEE, networkPassphrase })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const simulation = await server.simulateTransaction(draft);
  if (rpc.Api.isSimulationError(simulation)) return { status: "refused", error: explain(simulation.error) };
  return { status: "passes", transaction: rpc.assembleTransaction(draft, simulation).build() };
}

export async function simulateAndSend(
  server: rpc.Server,
  source: Keypair,
  operation: xdr.Operation,
  networkPassphrase: string,
): Promise<SendResult> {
  const simulated = await simulate(server, source.publicKey(), operation, networkPassphrase);
  if (simulated.status === "refused") return simulated;
  const { transaction } = simulated;
  transaction.sign(source);
  const sent = await server.sendTransaction(transaction);
  if (sent.status === "ERROR") return { status: "refused", hash: sent.hash, error: "The network rejected the transaction." };
  const result = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { status: "sent", hash: sent.hash, ledger: result.ledger, value: result.returnValue };
  }
  return { status: "refused", hash: sent.hash, error: `The transaction ended as ${result.status}.` };
}

const KNOWN_ERRORS: Record<string, string> = {
  "1205": "Blend: the loan would be unhealthy (1205)",
  "1206": "Blend: this pool status does not allow it (1206)",
  "1212": "Blend: a liquidation auction is in progress (1212)",
  "3002": "The key's rule does not cover this contract (3002)",
  "4201": "BlendWarden: not installed (4201)",
  "4202": "BlendWarden: nobody signed (4202)",
  "4204": "BlendWarden: function not allowed (4204)",
  "4206": "BlendWarden: the money would leave the account (4206)",
  "4209": "BlendWarden: request type not allowed (4209)",
  "4210": "BlendWarden: token not allowed (4210)",
  "4211": "BlendWarden: amount outside the limit (4211)",
};

/** Turns a host error dump into one line. */
export function explain(error: string): string {
  const code = /Error\(Contract, #(\d+)\)/.exec(error)?.[1];
  if (code) return KNOWN_ERRORS[code] ?? `contract error ${code}`;
  return error.split("\n")[0]!.slice(0, 200);
}
