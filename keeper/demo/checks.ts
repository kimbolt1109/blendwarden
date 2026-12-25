/** Compares what the demo recorded with what the test network says now. */

import { Contract, type Transaction, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { explain, messageOf, refusalCode, reportOf } from "../src/errors.ts";
import type { Network } from "../src/network.ts";
import type { Report, Step } from "./report.ts";

export interface Check {
  what: string;
  /** What is not as recorded. */
  problem?: string;
  /** Why nobody can tell any more. */
  unknown?: string;
}

/** What Horizon knows about a transaction. */
interface Found {
  successful: boolean;
  result_xdr: string;
  envelope_xdr: string;
}

const TRIES = 5;
const ANSWER_WITHIN_MS = 20_000;

/** Every step that is said to be on the ledger, and whether it ended there as recorded. */
export function checkSteps({ steps }: Report, horizon: string, network: Network): Promise<Check[]> {
  const onLedger = steps.filter(({ outcome }) => outcome !== "refused");
  return Promise.all(
    onLedger.map(({ id, what, outcome, hash }) =>
      check(`${id}  ${what}  ${hash}`, async () => {
        const found = await lookUp(hash, horizon, network);
        if (!found) return "the ledger has no such transaction";
        if (outcome === "sent") return found.successful ? undefined : "it failed";
        if (found.successful) return "it went through, and must not have";
        return isStoppedByContract(found) ? undefined : "it failed, but not in the contract call";
      }),
    ),
  );
}

/** The theft that BlendWarden stopped: the same call as the one that worked under the plain rule, stopped for the recorded reason. */
export function checkTheft({ steps }: Report, horizon: string, network: Network): Promise<Check[]> {
  const [worked, stopped] = ["A0", "A1"].map((id) => steps.find((step) => step.id === id));
  if (!worked || !stopped) return Promise.resolve([{ what: "The theft is on record", problem: "step A0 or A1 is missing" }]);
  const sameCall = check("A1 is the same call as A0: same function, same arguments", async () => {
    const [one, other] = await Promise.all([worked, stopped].map(({ hash }) => lookUp(hash, horizon, network)));
    return one && other && callOf(one, network) === callOf(other, network) ? undefined : "it is another call";
  });
  return Promise.all([sameCall, checkReason(stopped, network)]);
}

async function checkReason({ code, hash = "" }: Step, network: Network): Promise<Check> {
  const what = `A1 was stopped with this reason: ${code === undefined ? "none recorded" : explain(code)}`;
  try {
    const found = await network.ask(() => network.server.getTransaction(hash));
    const reason = found.status === rpc.Api.GetTransactionStatus.FAILED ? refusalCode(reportOf(found.diagnosticEventsXdr ?? [])) : undefined;
    if (reason === undefined) return { what, unknown: "this node does not say why. Nodes forget the reason after about a week" };
    return { what, problem: reason === code ? undefined : `the ledger says: ${explain(reason)}` };
  } catch (error) {
    return { what, unknown: messageOf(error) };
  }
}

/** Every deployed contract, and whether its code is the file in wasm/ that `sums` lists. */
export function checkCode({ contracts, loans }: Report, sums: Record<string, string>, network: Network): Promise<Check[]> {
  const files: [id: string, file: string][] = [
    [contracts.pool, "pool"],
    [contracts.oracle, "demo_oracle"],
    [contracts.blendGuard, "blend_guard"],
    [contracts.comet, "comet"],
    [contracts.backstop, "backstop"],
    [contracts.poolFactory, "pool_factory"],
    ...loans.map(({ account }): [string, string] => [account, "warden_account"]),
  ];
  const ownCode = files.map(([id, file]) =>
    check(`${id} runs wasm/${file}.wasm`, async () => {
      const code = await codeOf(id, network);
      if (code?.type !== "contractExecutableWasm") return "there is no such contract";
      return code.wasmHash.toString() === sums[file] ? undefined : `its code has the hash ${code.wasmHash}`;
    }),
  );
  const tokens = [contracts.usdc, contracts.xlm].map((id) =>
    check(`${id} is one of Stellar's own token contracts`, async () =>
      (await codeOf(id, network))?.type === "contractExecutableStellarAsset" ? undefined : "it is something else"),
  );
  return Promise.all([...ownCode, ...tokens]);
}

async function check(what: string, findProblem: () => Promise<string | undefined>): Promise<Check> {
  return { what, problem: await findProblem().catch(messageOf) };
}

async function lookUp(hash: string | undefined, horizon: string, { pause }: Network): Promise<Found | undefined> {
  let why = "";
  for (let left = TRIES; left > 0; left--) {
    if (why) await pause();
    try {
      const response = await fetch(`${horizon}/transactions/${hash}`, { signal: AbortSignal.timeout(ANSWER_WITHIN_MS) });
      if (response.ok) return (await response.json()) as Found;
      if (response.status === 404) return undefined;
      why = `status ${response.status}`;
    } catch (error) {
      why = messageOf(error);
    }
  }
  throw new Error(`no answer from ${new URL(horizon).host}: ${why}`);
}

/** The contract, the function and the arguments, without the signatures. */
function callOf({ envelope_xdr }: Found, { passphrase }: Network): string | undefined {
  const [operation] = (TransactionBuilder.fromXdr(envelope_xdr, passphrase) as Transaction).operations;
  return operation?.type === "invokeHostFunction" ? operation.func.toXdr("base64") : undefined;
}

/** True if the contract call itself was stopped, and the failure is not about fees or signatures of the transaction. */
function isStoppedByContract({ result_xdr }: Found): boolean {
  const { result } = xdr.TransactionResult.fromXdr(result_xdr, "base64");
  const [first] = result.type === "txFailed" ? result.results : [];
  return first?.type === "opInner" && first.tr.type === "invokeHostFunction" && first.tr.invokeHostFunctionResult.type === "invokeHostFunctionTrapped";
}

async function codeOf(id: string, network: Network): Promise<xdr.ContractExecutable | undefined> {
  const found = await network.entry(new Contract(id).getFootprint());
  const instance = found?.type === "contractData" ? found.contractData.val : undefined;
  return instance?.type === "scvContractInstance" ? instance.instance.executable : undefined;
}
