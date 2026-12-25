/** Makes the keys and deploys a Blend v2 pool like the mainnet one, with two test tokens and a price feed we control. */

import { Asset, Keypair, Networks, Operation, hash, type xdr } from "@stellar/stellar-sdk";
import { requestsToScVal } from "../src/chain.ts";
import { address, bool, bytes, i128, list, struct, text, u32 } from "../src/scval.ts";
import { ONE } from "./attempts.ts";
import { readWasm } from "./files.ts";
import type { RunStep } from "./loan.ts";
import type { Contracts } from "./report.ts";
import { contractId, fromHex, randomSalt } from "./testnet.ts";

export const START_PRICE = 1_200_000n;

const CONTRACT_FILES = ["comet", "backstop", "pool_factory", "pool", "demo_oracle", "blend_guard", "warden_account"];

/** New keys with test XLM, by the names we give them. */
export async function makeKeys<Name extends string>(step: RunStep, names: readonly Name[]): Promise<Record<Name, Keypair>> {
  const secrets = await step("Make keys", async () => Object.fromEntries(names.map((name) => [name, Keypair.random().secret()])));
  const keys = Object.fromEntries(names.map((name) => [name, Keypair.fromSecret(secrets[name]!)])) as Record<Name, Keypair>;
  await Promise.all(names.map((name) => step(`Fund ${name}`, (net) => net.fund(keys[name].publicKey()))));
  return keys;
}

/** Puts the contracts' code on the ledger. Returns its hashes, by file name. */
export async function uploadCode(step: RunStep, payer: Keypair): Promise<Record<string, string>> {
  const files = CONTRACT_FILES.map((name) => ({ name, wasm: readWasm(name) }));
  const hashes = Object.fromEntries(files.map(({ name, wasm }) => [name, Buffer.from(hash(wasm)).toString("hex")]));
  const begunWith = await step("Read contract files", async () => hashes);
  if (CONTRACT_FILES.some((name) => begunWith[name] !== hashes[name])) {
    throw new Error("The files in wasm/ have changed since this run began, so it cannot be continued.");
  }
  for (const { name, wasm } of files) {
    await step(`Upload ${name}`, async (net) => {
      await net.send(payer, () => Operation.uploadContractWasm({ wasm }), `upload of ${name}`);
    });
  }
  return hashes;
}

export interface PoolSetup {
  /** Pays for everything and may change prices and the pool's status. */
  admin: Keypair;
  /** Issues the test USDC and BLND. */
  issuer: Keypair;
  /** Hashes of the uploaded code, by file name. */
  code: Record<string, string>;
}

export async function deployPool(step: RunStep, { admin, issuer, code }: PoolSetup): Promise<Contracts> {
  const me = address(admin.publicKey());
  const deploy = (name: string, args: xdr.ScVal[], salt?: Uint8Array<ArrayBuffer>) =>
    step(`Deploy ${name}`, (net) => net.deploy(admin, code[name]!, args, salt));
  const call = (what: string, contract: string, functionName: string, args: xdr.ScVal[]) =>
    step(what, (net) => net.invoke(admin, contract, functionName, args));

  const usdcAsset = new Asset("USDC", issuer.publicKey());
  const blndAsset = new Asset("BLND", issuer.publicKey());
  const pay = (asset: Asset, amount: string) =>
    Operation.payment({ source: issuer.publicKey(), destination: admin.publicKey(), asset, amount });
  const issue = [
    Operation.changeTrust({ asset: usdcAsset }),
    Operation.changeTrust({ asset: blndAsset }),
    pay(usdcAsset, "10100000"),
    pay(blndAsset, "2100000"),
  ];
  await step("Issue USDC and BLND", (net) => net.sendClassic(admin, issue, [admin, issuer], "issuing the test tokens"));
  for (const asset of [usdcAsset, blndAsset]) {
    await step(`Create the ${asset.code} contract`, (net) =>
      net.send(admin, () => Operation.createStellarAssetContract({ asset }), `${asset.code} contract`));
  }
  const [usdc, blnd, xlm] = [usdcAsset, blndAsset, Asset.native()].map((a) => a.contractId(Networks.TESTNET)) as [string, string, string];

  const oracle = await deploy("demo_oracle", [me]);
  await call("Set the USDC price", oracle, "set_price", [address(usdc), i128(ONE)]);
  await call("Set the XLM price", oracle, "set_price", [address(xlm), i128(START_PRICE)]);

  const comet = await deploy("comet", []);
  await call("Open the BLND and USDC exchange", comet, "init", [
    me,
    list(address(blnd), address(usdc)),
    list(i128((ONE * 8n) / 10n), i128((ONE * 2n) / 10n)),
    list(i128(1_000n * ONE), i128(25n * ONE)),
    i128(30_000n),
  ]);
  const mostPaid = list(i128(2_000_000n * ONE), i128(50_000n * ONE));
  await call("Buy exchange shares", comet, "join_pool", [i128(199_900n * ONE), mostPaid, me]);

  // The factory and the backstop each need the other's address first.
  const backstopSalt = Uint8Array.from(await step("Choose the backstop's address", async () => Array.from(randomSalt())));
  const factoryInit = struct({
    backstop: address(contractId(admin, backstopSalt)),
    blnd_id: address(blnd),
    pool_hash: bytes(fromHex(code.pool!)),
  });
  const poolFactory = await deploy("pool_factory", [factoryInit]);
  // Emissions stay off, so nothing ever calls the emitter. Our own address fills its place.
  const backstop = await deploy("backstop", [address(comet), me, address(blnd), address(usdc), address(poolFactory), list()], backstopSalt);

  const pool = (await step("Deploy pool", (net) =>
    net.invoke(admin, poolFactory, "deploy", [
      me, text("BlendWarden demo"), bytes(randomSalt()), address(oracle), u32(1_000_000), u32(4), i128(ONE),
    ]))) as string;
  for (const [index, [name, asset, factor]] of ([["USDC", usdc, 9_500_000], ["XLM", xlm, 7_500_000]] as const).entries()) {
    await call(`Propose ${name} for the pool`, pool, "queue_set_reserve", [address(asset), reserve(index, factor)]);
    await call(`Add ${name} to the pool`, pool, "set_reserve", [address(asset)]);
  }
  await call("Back the pool", backstop, "deposit", [me, address(pool), i128(50_000n * ONE)]);
  await call("Take the pool out of setup", pool, "set_status", [u32(3)]);
  await call("Update the pool's status", pool, "update_status", []);
  await call("Open the pool", pool, "set_status", [u32(0)]);
  // Enough to lend 560 USDC to thousands of visitors.
  const lend = requestsToScVal([{ request_type: 0, address: usdc, amount: 10_000_000n * ONE }]);
  await call("Lend 10,000,000 USDC to the pool", pool, "submit", [me, me, me, lend]);

  const blendGuard = await deploy("blend_guard", []);
  return { pool, oracle, usdc, xlm, blendGuard, comet, backstop, poolFactory };
}

/** The collateral and debt factors are those of the mainnet Fixed v2.1 pool on 2026-12-15. The interest rates are made up. */
function reserve(index: number, reserveFactor: number): xdr.ScVal {
  const numbers = {
    decimals: 7, c_factor: reserveFactor, l_factor: reserveFactor, util: 7_500_000, max_util: 9_500_000,
    r_base: 100_000, r_one: 500_000, r_two: 5_000_000, r_three: 15_000_000, reactivity: 20, index,
  };
  const fields = Object.fromEntries(Object.entries(numbers).map(([name, n]) => [name, u32(n)]));
  return struct({ ...fields, supply_cap: i128(100_000_000n * ONE), enabled: bool(true) });
}
