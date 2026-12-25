/** Looks up what kind of accounts these are, and what they hold in a Blend pool. */

import { Positions } from "@blend-capital/blend-sdk";
import { Address, Contract, type rpc, type xdr } from "@stellar/stellar-sdk";
import type { Network } from "../src/network.ts";

const KEYS_IN_A_QUESTION = 100;

export const isContract = (account: string): boolean => account.startsWith("C");

/** Contract -> the hash of the code it runs. */
export async function codeOf(network: Network, contracts: string[]): Promise<Map<string, string>> {
  const entries = await readEntries(network, contracts.map((id) => new Contract(id).getFootprint()));
  const codes = new Map<string, string>();
  for (const { val } of entries) {
    if (val.type !== "contractData" || val.contractData.val.type !== "scvContractInstance") continue;
    const { executable } = val.contractData.val.instance;
    if (executable.type !== "contractExecutableWasm") continue;
    codes.set(Address.fromScAddress(val.contractData.contract).toString(), executable.wasmHash.toString());
  }
  return codes;
}

/** The contracts that can approve a call by their own rules. Only those can be smart accounts. */
export async function smartAccountsAmong(network: Network, accounts: string[]): Promise<Set<string>> {
  const codes = await codeOf(network, accounts.filter(isContract));
  const canApprove = new Map<string, boolean>();
  for (const hash of new Set(codes.values())) canApprove.set(hash, await exportsCheckAuth(network, hash));
  return new Set([...codes].filter(([, hash]) => canApprove.get(hash)).map(([id]) => id));
}

/** Account -> its position. Accounts without one are left out. */
export async function positionsOf(network: Network, pool: string, accounts: string[]): Promise<Map<string, Positions>> {
  const entries = await readEntries(network, accounts.map((id) => Positions.ledgerKey(pool, id)));
  return new Map(entries.map(({ key, val }) => [ownerOf(key), Positions.fromLedgerEntryData(val)]));
}

async function exportsCheckAuth(network: Network, hash: string): Promise<boolean> {
  const { code } = await network.ask(async () => ({ code: await network.server.getContractWasmByHash(hash, "hex"), latestLedger: Infinity }));
  const module = await WebAssembly.compile(new Uint8Array(code));
  return WebAssembly.Module.exports(module).some(({ name }) => name === "__check_auth");
}

async function readEntries(network: Network, keys: xdr.LedgerKey[]): Promise<rpc.Api.LedgerEntryResult[]> {
  const found: rpc.Api.LedgerEntryResult[] = [];
  for (let i = 0; i < keys.length; i += KEYS_IN_A_QUESTION) {
    const some = keys.slice(i, i + KEYS_IN_A_QUESTION);
    found.push(...(await network.ask(() => network.server.getLedgerEntries(...some))).entries);
  }
  return found;
}

function ownerOf(key: xdr.LedgerKey): string {
  if (key.type !== "contractData" || key.contractData.key.type !== "scvVec") throw new Error("This is not the key of a position.");
  return Address.fromScVal(key.contractData.key.vec![1]!).toString();
}
