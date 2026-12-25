import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contract } from "@stellar/stellar-sdk";
import { KNOWN_ERRORS, explain, messageOf, refusalCode } from "../src/errors.ts";

/** The error numbers inside a built contract. */
function errorsOf(file: string): number[] {
  const wasm = readFileSync(new URL(`../../wasm/${file}.wasm`, import.meta.url));
  return contract.Spec.fromWasm(wasm).errorCases().map(({ value }) => value);
}
const known = Object.keys(KNOWN_ERRORS).map(Number);

test("every error that BlendWarden can give has words of its own, and there are no words for others", () => {
  const codes = errorsOf("blend_guard");
  assert.ok(codes.includes(4214));
  assert.deepEqual(known.filter((code) => explain(code).startsWith("BlendWarden: ")), codes.toSorted());
  assert.equal(new Set(known.map((code) => KNOWN_ERRORS[code])).size, known.length);
});

/** Stellar's own token contract is part of the network, so no file here lists its errors. */
const isToken = (code: number) => explain(code).startsWith("The token: ");

test("every other error that has words exists in Blend's pool or in the smart account, or is the token's", () => {
  assert.deepEqual(known.filter(isToken), [9, 10]);
  const isBlend = (code: number) => explain(code).startsWith("Blend: ");
  const pool = errorsOf("pool");
  assert.deepEqual(known.filter(isBlend).filter((code) => !pool.includes(code)), []);
  const account = errorsOf("warden_account");
  const others = known.filter((code) => !isBlend(code) && !isToken(code) && code < 4200);
  assert.ok(others.length > 0);
  assert.deepEqual(others.filter((code) => !account.includes(code)), []);
});

test("explains contract errors in one line", () => {
  assert.match(explain(refusalCode("HostError: Error(Contract, #1212)\n\nEvent log")!), /auction is in progress/);
  assert.equal(explain(refusalCode("HostError: Error(Contract, #77)")!), "A contract refused (77)");
});

test("finds the reason of a smart account in the log", () => {
  const report = `HostError: Error(Auth, InvalidAction)

Event log (newest first):
   0: [Diagnostic Event] topics:[error, Error(Auth, InvalidAction)], data:["failed account authentication with error", C…, Error(Contract, #4206)]
   1: [Diagnostic Event] topics:[error, Error(Contract, #4206)], data:["failing with contract error", 4206]`;
  assert.equal(refusalCode(report), 4206);
});

test("other faults of the host are not refusals, whatever the log says", () => {
  const log = "\n\nEvent log (newest first):\n   0: [Diagnostic Event] topics:[error, Error(Contract, #4206)]";
  for (const fault of ["Error(Budget, ExceededLimit)", "Error(Storage, MissingValue)", "Error(WasmVm, InvalidAction)", "Error(Value, InvalidInput)"]) {
    assert.equal(refusalCode(`HostError: ${fault}${log}`), undefined);
  }
  assert.equal(refusalCode("HostError: Error(Auth, InvalidAction)\n\nEvent log: signature has expired"), undefined);
  assert.equal(refusalCode("the server is busy"), undefined);
});

test("reads every kind of error that the network code can meet", () => {
  assert.equal(messageOf(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") })), "fetch failed (ECONNREFUSED)");
  assert.equal(messageOf({ code: -32603, message: "internal error" }), "internal error");
  assert.equal(messageOf({ code: 1 }), '{"code":1}');
  assert.equal(messageOf("text"), "text");
});
