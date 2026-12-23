import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Keypair, Networks, xdr } from "@stellar/stellar-sdk";
import { authorize, freshNonces } from "../src/authorize.ts";
import { requestsToScVal } from "../src/chain.ts";
import { explain } from "../src/send.ts";

/** Written by the Rust test `vector`, after the pool accepted these entries. */
const accepted = JSON.parse(readFileSync(new URL("accepted-entries.json", import.meta.url), "utf8"));
const bytes = (hex: string) => Buffer.from(hex, "hex");
const args = accepted.args.map((hex: string) => xdr.ScVal.fromXDR(bytes(hex))) as xdr.ScVal[];
const keeper = Keypair.fromRawEd25519Seed(Buffer.alloc(32, accepted.keeperSeedByte));

test("builds the same entries, byte for byte, that the Stellar host accepted", () => {
  const entries = authorize(
    { account: accepted.account, ruleId: accepted.ruleId, contract: accepted.pool, functionName: "submit_with_allowance", args },
    keeper,
    {
      networkPassphrase: Networks.TESTNET,
      expirationLedger: accepted.expirationLedger,
      nonces: [BigInt(accepted.nonce), BigInt(accepted.nonce) + 1n],
    },
  );
  assert.deepEqual(entries.map((e) => Buffer.from(e.toXDR()).toString("hex")), accepted.entries);
});

test("encodes requests the way the pool reads them", () => {
  const encoded = requestsToScVal([{ request_type: 5, address: accepted.usdc, amount: 1_100_000_000n }]);
  assert.equal(Buffer.from(encoded.toXDR()).toString("hex"), accepted.args[3]);
});

test("nonces are positive and differ", () => {
  for (let i = 0; i < 1_000; i++) {
    const [a, b] = freshNonces();
    assert.ok(a >= 0n && b >= 0n && a !== b && a < 2n ** 63n && b < 2n ** 63n);
  }
});

test("explains contract errors in one line", () => {
  assert.match(explain("HostError: Error(Contract, #1212)\n\nEvent log"), /auction is in progress/);
  assert.equal(explain("HostError: Error(Contract, #77)"), "contract error 77");
});
