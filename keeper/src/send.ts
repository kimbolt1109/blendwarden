/**
 * Sends one transaction and finds out what became of it. There are three answers:
 * it worked, a contract refused it, or there is trouble that says nothing about any
 * contract. A signed transaction can land only once, so sending the same one again
 * is safe. A new one is safe only when the old one has ended.
 */

import { Account, type Keypair, Operation, Transaction, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { type CallToAuthorize, authorize, freshNonces } from "./authorize.ts";
import { explain, messageOf, refusalCode, reportOf } from "./errors.ts";
import type { Network } from "./network.ts";

const FEE = "1000000";
const VALID_SECONDS = 120;
/** A signature is valid for about five minutes. */
const VALID_LEDGERS = 60;
/** Give up on the network after this many questions in a row without an answer. */
const MOST_SILENCES = 15;
/** By then a node that gets new ledgers knows what became of a transaction. */
const KNOWN_AFTER_SECONDS = 60;

export interface Sent {
  status: "sent";
  hash: string;
  ledger: number;
  value?: xdr.ScVal;
}

export interface Refused {
  status: "refused";
  code: number;
  error: string;
  /** Set when the refusal is on the ledger. Without it, nothing was sent. */
  hash?: string;
}

export interface Trouble {
  status: "trouble";
  error: string;
  hash?: string;
  /**
   * What became of the transaction, if there was one. "open": it may still land, so
   * send nothing in its place. "dropped": it never will. "failed": it is on the
   * ledger without effect, and the node does not say why. "unknown": its time is over,
   * but no node remembers if it landed. Look at the loan again before you send another.
   */
  fate?: "open" | "dropped" | "failed" | "unknown";
}

export type Outcome = Sent | Refused | Trouble;

export interface Passes {
  status: "passes";
  transaction: Transaction;
  resources: xdr.SorobanTransactionData;
}

/** Holds the signed transaction whose end is not known yet. */
export interface Outbox {
  envelope?: string;
}

/** A contract call by a smart account, signed by one key under one of the account's rules. */
export async function signedCall(
  network: Network,
  call: CallToAuthorize,
  signer: Keypair,
  nonces = freshNonces(),
): Promise<xdr.Operation> {
  const expirationLedger = (await network.ledger()) + VALID_LEDGERS;
  const auth = authorize(call, signer, { networkPassphrase: network.passphrase, expirationLedger, nonces });
  const { contract, functionName, args } = call;
  return Operation.invokeContractFunction({ contract, function: functionName, args, auth });
}

/** Asks the network what would happen. Signatures and policies are checked for real. */
export async function simulate(
  network: Network,
  source: string,
  operation: xdr.Operation | Promise<xdr.Operation>,
  sequence?: string,
): Promise<Passes | Refused | Trouble> {
  try {
    const ready = await operation;
    const draft = await build(network, source, [ready], sequence);
    const answer = await network.ask(() => network.server.simulateTransaction(draft));
    if (rpc.Api.isSimulationError(answer)) return simulationTrouble(answer);
    if (rpc.Api.isSimulationRestore(answer)) return trouble("Some contract data is archived. It has to be restored first.");
    const transaction = rpc.assembleTransaction(draft, answer).build();
    return { status: "passes", transaction, resources: answer.transactionData.build() };
  } catch (error) {
    return trouble(messageOf(error));
  }
}

/** Simulates a contract call and, if it passes, sends exactly what was simulated. */
export async function send(
  network: Network,
  source: Keypair,
  operation: xdr.Operation | Promise<xdr.Operation>,
  outbox: Outbox,
  sequence?: string,
): Promise<Outcome> {
  const simulated = await simulate(network, source.publicKey(), operation, sequence);
  if (simulated.status !== "passes") return simulated;
  simulated.transaction.sign(source);
  return dispatch(network, simulated.transaction, outbox);
}

/**
 * A transaction that ends by itself if it does not land within two minutes. It lands
 * only if the source account sends nothing else after `sequence` was read.
 */
export async function build(
  network: Network,
  source: string,
  operations: xdr.Operation[],
  sequence?: string,
): Promise<Transaction> {
  const last = sequence ?? (await network.sequence(source));
  if (last === undefined) throw new Error(`There is no account ${source} on this network.`);
  const builder = new TransactionBuilder(new Account(source, last), { fee: FEE, networkPassphrase: network.passphrase });
  operations.forEach((operation) => builder.addOperation(operation));
  return builder.setTimeout(VALID_SECONDS).build();
}

/** The outbox gets the signed transaction before the network does, so that nobody can forget it and send another. */
export async function dispatch(network: Network, transaction: Transaction, outbox: Outbox): Promise<Outcome> {
  if (outbox.envelope !== undefined) throw new Error("An earlier transaction may still land. Settle it first.");
  outbox.envelope = transaction.toXdr();
  return conclude(network, transaction, outbox, true);
}

/** What became of the transaction in the outbox. Undefined when the outbox is empty. */
export async function settle(network: Network, outbox: Outbox): Promise<Outcome | undefined> {
  if (outbox.envelope === undefined) return undefined;
  const transaction = TransactionBuilder.fromXdr(outbox.envelope, network.passphrase) as Transaction;
  return conclude(network, transaction, outbox, false);
}

async function conclude(network: Network, transaction: Transaction, outbox: Outbox, isNew: boolean): Promise<Outcome> {
  const outcome = await follow(network, transaction, isNew);
  if (!isOpen(outcome)) outbox.envelope = undefined;
  return outcome;
}

export const isSent = (outcome: Outcome): outcome is Sent => outcome.status === "sent";
/** The transaction may still land. */
export const isOpen = (outcome: Outcome): boolean => outcome.status === "trouble" && outcome.fate === "open";
/** The transaction is on the ledger, but without effect. */
export const hasFailed = (outcome: Outcome): outcome is Refused | Trouble =>
  outcome.status === "refused" ? outcome.hash !== undefined : outcome.status === "trouble" && outcome.fate === "failed";

/** Hands over one signed transaction as often as needed and looks for it until its end is known. */
async function follow(network: Network, transaction: Transaction, isNew: boolean): Promise<Outcome> {
  const hash = toHex(transaction.hash());
  const open = (reason: string): Trouble => ({ status: "trouble", hash, fate: "open", error: `${reason} The transaction may still land.` });
  let isAccepted = false;
  let mayHaveArrived = !isNew;
  let silences = 0;
  let why = "";
  const answerTo = async <T>(question: Promise<T>): Promise<T | undefined> => {
    try {
      return await question;
    } catch (error) {
      why = messageOf(error);
      return undefined;
    }
  };

  while (true) {
    if (!isAccepted) {
      const answer = await answerTo(network.server.sendTransaction(transaction));
      // An objection proves nothing once a copy may have arrived, because that copy may have used up the sequence
      // number. Nor does it if the server is behind: it does not know our last transaction yet.
      if (answer?.status === "ERROR" && !mayHaveArrived && !network.isBehind(answer)) {
        const error = `The network did not take the transaction (${answer.errorResult?.result.type ?? "no reason given"}).`;
        return { status: "trouble", hash, fate: "dropped", error };
      }
      isAccepted = answer?.status === "PENDING" || answer?.status === "DUPLICATE";
      mayHaveArrived ||= isAccepted || answer === undefined;
    }
    await network.pause();
    const found = await answerTo(network.server.getTransaction(hash));
    const end = found && endOf(network, transaction, hash, found);
    if (end) return end;
    silences = found ? 0 : silences + 1;
    if (silences === MOST_SILENCES) return open(`The network stopped answering (${why}).`);
    if (found && Date.now() / 1000 > deadlineOf(transaction) + KNOWN_AFTER_SECONDS) return open("The node answers, but it gets no new ledgers.");
  }
}

const deadlineOf = (transaction: Transaction): number => Number(transaction.timeBounds?.maxTime);

function endOf(network: Network, transaction: Transaction, hash: string, found: rpc.Api.GetTransactionResponse): Outcome | undefined {
  if (found.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    const deadline = deadlineOf(transaction);
    if (Number(found.latestLedgerCloseTime) < deadline) return undefined;
    if (Number(found.oldestLedgerCloseTime) > deadline - VALID_SECONDS) {
      return { status: "trouble", hash, fate: "unknown", error: "The node does not remember that far back, so nobody knows if the transaction landed." };
    }
    return { status: "trouble", hash, fate: "dropped", error: "The transaction did not land in time." };
  }
  network.notBefore(found.ledger);
  if (found.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    return { status: "sent", hash, ledger: found.ledger, value: found.returnValue };
  }
  const code = refusalCode(reportOf(found.diagnosticEventsXdr ?? []));
  if (code !== undefined) return { status: "refused", hash, code, error: explain(code) };
  return { status: "trouble", hash, fate: "failed", error: "The transaction failed on the ledger, and the node does not say why." };
}

/** The text of the answer names the host's error. The contract's own code may be in the events only. */
export function simulationTrouble({ error: report, events }: Pick<rpc.Api.SimulateTransactionErrorResponse, "error" | "events">): Refused | Trouble {
  const code = refusalCode(`${report}\n${reportOf(events)}`);
  if (code !== undefined) return { status: "refused", code, error: explain(code) };
  const line = report.split("\n").find((text) => text.includes("Error(")) ?? report.split("\n")[0]!;
  return trouble(line.trim().slice(0, 200));
}

function trouble(error: string): Trouble {
  return { status: "trouble", error };
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
