/** The stand-in is only worth something if it notices calls that the real contracts would not take. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Asset, Keypair, Networks } from "@stellar/stellar-sdk";
import { address, bool, byAddress, bytes, i128, list, struct, symbol, text, u32 } from "../src/scval.ts";
import { Mismatch, readArguments, readType } from "./stand-in/interfaces.ts";

const token = Asset.native().contractId(Networks.TESTNET);
const me = address(Keypair.random().publicKey());
const params = {
  pool: address(token),
  repay: byAddress({ [token]: i128(300n) }),
  collateral: byAddress({}),
  max_requests: u32(4),
  allow_claim: bool(false),
};
const request = { address: address(token), amount: i128(1n), request_type: u32(5) };

test("takes calls that fit", () => {
  assert.deepEqual(readArguments("demo_oracle", "set_price", [address(token), i128(5n)]), { asset: token, price: 5n });
  assert.deepEqual(readType("blend_guard", "WardenParams", struct(params)), {
    pool: token, repay: [[token, 300n]], collateral: [], max_requests: 4, allow_claim: false,
  });
  readArguments("pool", "submit_with_allowance", [me, me, me, list(struct(request))]);
});

const factoryCall = (salt: number, price = i128(1n)) => [me, text("name"), bytes(new Uint8Array(salt)), address(token), u32(1), u32(4), price];
const { collateral, ...withoutCollateral } = params;
const { repay, ...others } = withoutCollateral;

const wrong: Record<string, () => unknown> = {
  "a function that does not exist": () => readArguments("demo_oracle", "set_prices", [address(token), i128(5n)]),
  "a missing argument": () => readArguments("demo_oracle", "set_price", [address(token)]),
  "a constructor without its arguments": () => readArguments("backstop", "__constructor", []),
  "a number of another size": () => readArguments("demo_oracle", "set_price", [address(token), u32(5)]),
  "bytes that are too short": () => readArguments("pool_factory", "deploy", factoryCall(31)),
  "a struct without one of its fields": () => readType("blend_guard", "WardenParams", struct(withoutCollateral)),
  "the guard's old parameters": () => readType("blend_guard", "WardenParams", struct({ ...others, caps: repay })),
  "a field with another name": () => readArguments("pool", "submit_with_allowance", [me, me, me, list(struct({ ...request, amount: i128(1n), kind: u32(5) }))]),
  "a symbol in place of an address": () => readArguments("demo_oracle", "set_price", [symbol("XLM"), i128(5n)]),
};

for (const [what, call] of Object.entries(wrong)) {
  test(`turns away ${what}`, () => assert.throws(call, Mismatch));
}

test("the factory call of the demo has the right shape", () => {
  readArguments("pool_factory", "deploy", factoryCall(32));
});
