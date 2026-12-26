/** The ledger entries that have to stay live for the page and for `npm run verify`. */

import { Contract, xdr } from "@stellar/stellar-sdk";
import type { Report } from "./report.ts";
import { fromHex } from "./testnet.ts";

export const contractKeys = ({ contracts, loans }: Report): xdr.LedgerKey[] =>
  [...Object.values(contracts), ...loans.map(({ account }) => account)].map((id) => new Contract(id).getFootprint());

export const codeKeys = ({ wasmSha256 }: Report): xdr.LedgerKey[] =>
  Object.values(wasmSha256).map((sum) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: fromHex(sum) })));
