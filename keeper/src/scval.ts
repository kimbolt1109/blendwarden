/** Contract values, spelled out field by field. */

import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

export const address = (id: string): xdr.ScVal => Address.fromString(id).toScVal();
export const symbol = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
export const u32 = (value: number): xdr.ScVal => xdr.ScVal.scvU32(value);
export const i128 = (value: bigint): xdr.ScVal => nativeToScVal(value, { type: "i128" });
export const bytes = (value: Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(value);
export const text = (value: string): xdr.ScVal => xdr.ScVal.scvString(value);
export const bool = (value: boolean): xdr.ScVal => xdr.ScVal.scvBool(value);
export const list = (...items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items);

/** A contract struct: a map with symbol keys in alphabetical order. */
export function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((name) => new xdr.ScMapEntry({ key: symbol(name), val: fields[name]! })),
  );
}

/** A map with address keys, in the order the host sorts them. */
export function byAddress(entries: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.entries(entries)
      .map(([id, val]) => ({ order: Address.fromString(id).toScAddress().toXDR(), entry: new xdr.ScMapEntry({ key: address(id), val }) }))
      .sort((a, b) => compareBytes(a.order, b.order))
      .map(({ entry }) => entry),
  );
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const at = a.findIndex((byte, i) => byte !== b[i]);
  return at === -1 ? 0 : a[at]! - (b[at] ?? 0);
}
