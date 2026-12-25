/**
 * The interfaces inside the built WASM files. Values that do not fit them are
 * turned away here, as the real contracts would turn them away.
 */

import { readFileSync } from "node:fs";
import { contract, hash, xdr } from "@stellar/stellar-sdk";

const WASM_FILES = ["comet", "backstop", "pool_factory", "pool", "demo_oracle", "blend_guard", "warden_account"] as const;

export type Code = (typeof WASM_FILES)[number] | "token";
export type Named = Record<string, unknown>;

/** A call or a value that the contract's interface does not allow. */
export class Mismatch extends Error {}

/** Leaves "any value" as it is, so that the contract that gets it in the end can check it. */
class Interface extends contract.Spec {
  override scValToNative<T>(value: xdr.ScVal, type: xdr.ScSpecTypeDef): T {
    return type.type === "scSpecTypeVal" ? (value as T) : super.scValToNative<T>(value, type);
  }
}

const interfaces = {} as Record<Code, Interface>;
const codeByHash = new Map<string, Code>();
for (const name of WASM_FILES) {
  const wasm = readFileSync(new URL(`../../../wasm/${name}.wasm`, import.meta.url));
  interfaces[name] = new Interface(contract.Spec.fromWasm(wasm).entries);
  codeByHash.set(Buffer.from(hash(wasm)).toString("hex"), name);
}
// A Stellar asset contract has no WASM file. Comet's share token has the same standard token functions.
interfaces.token = interfaces.comet;

export const codeWithHash = (hex: string): Code | undefined => codeByHash.get(hex);

/** The arguments by name, or a Mismatch when the function does not take them. */
export function readArguments(code: Code, name: string, args: xdr.ScVal[]): Named {
  const { inputs } = functionOf(code, name);
  if (inputs.length !== args.length) {
    throw new Mismatch(`${code}.${name} takes ${inputs.length} arguments, not ${args.length}.`);
  }
  return Object.fromEntries(
    inputs.map((input, i) => [String(input.name), read(code, args[i]!, input.type, `${code}.${name}, ${input.name}`)]),
  );
}

/** Values that are encoded already pass as they are. The contract that gets them checks them. */
export function writeArguments(code: Code, name: string, args: Named): xdr.ScVal[] {
  return functionOf(code, name).inputs.map((input) => {
    const value = args[String(input.name)];
    return value instanceof xdr.ScVal ? (value as xdr.ScVal) : interfaces[code].nativeToScVal(value, input.type);
  });
}

export function writeResult(code: Code, name: string, result: unknown): xdr.ScVal {
  const [type] = functionOf(code, name).outputs;
  return type && type.type !== "scSpecTypeResult" ? interfaces[code].nativeToScVal(result, type) : xdr.ScVal.scvVoid();
}

/** A struct or union of the contract, by name. */
export const readType = (code: Code, type: string, value: xdr.ScVal): unknown => read(code, value, named(type), `${code} ${type}`);
export const writeType = (code: Code, type: string, value: unknown): xdr.ScVal => interfaces[code].nativeToScVal(value, named(type));

/** Stellar's own token contract is part of the network, so no file here holds its error numbers. */
const TOKEN_ERRORS: Record<string, number> = { AllowanceError: 9, BalanceError: 10, TrustlineMissingError: 13 };

export function errorNumber(code: Code, name: string): number {
  if (code === "token") return TOKEN_ERRORS[name]!;
  const found = interfaces[code].entries
    .flatMap((entry) => (entry.type === "scSpecEntryUdtErrorEnumV0" ? entry.value.cases : []))
    .find((error) => String(error.name) === name);
  if (!found) throw new Error(`${code} has no error called ${name}.`);
  return found.value;
}

function functionOf(code: Code, name: string): xdr.ScSpecFunctionV0 {
  const found = interfaces[code].funcs().find((f) => String(f.name) === name);
  if (!found) throw new Mismatch(`${code} has no function ${name}.`);
  return found;
}

/** Decodes a value and encodes it again: a wrong type, order or field changes the bytes. */
function read(code: Code, value: xdr.ScVal, type: xdr.ScSpecTypeDef, what: string): unknown {
  let native: unknown;
  let again: string;
  try {
    native = interfaces[code].scValToNative(value, type);
    again = interfaces[code].nativeToScVal(native, type).toXdr("base64");
  } catch (error) {
    throw new Mismatch(`${what}: ${(error as Error).message.split("\n")[0]}`);
  }
  if (again !== value.toXdr("base64")) throw new Mismatch(`${what}: the value does not have the type of the interface.`);
  return native;
}

function named(type: string): xdr.ScSpecTypeDef {
  return xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name: type }));
}
