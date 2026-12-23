/**
 * The whole story on public testnet, from nothing: makes throwaway keys, deploys
 * Blend v2 and BlendWarden, opens two loans, steals under a plain rule, fails to
 * steal under BlendWarden's, and rescues both loans as the price falls.
 *
 *   npm run demo        a few minutes, writes deployments/testnet.json
 *
 * The keys live in memory only and are gone when the script ends.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Asset, Keypair, Networks, Operation, hash, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { Chain, requestsToScVal, short } from "../src/chain.ts";
import { REQUEST, SCALE, plan } from "../src/plan.ts";
import { address, bool, bytes, i128, list, struct, text, u32 } from "../src/scval.ts";
import type { SendResult } from "../src/send.ts";
import { ONE, attempts, submitArgs } from "./attempts.ts";
import { USDC_LIMIT, acceptUsdc, openLoan } from "./loan.ts";
import type { Contracts, Loan, Report, Step } from "./report.ts";
import { Testnet, contractId, randomSalt } from "./testnet.ts";

const THRESHOLDS = { trigger: (SCALE * 11n) / 10n, target: (SCALE * 5n) / 4n };
const CONTRACT_FILES = ["comet", "backstop", "pool_factory", "pool", "demo_oracle", "blend_guard", "warden_account"];

const net = new Testnet(process.env.RPC_URL);
const createdAt = new Date().toISOString();
const steps: Step[] = [];
const wasmSha256: Record<string, string> = {};
const [admin, issuer, keeper, ownerOne, ownerTwo] = Array.from({ length: 5 }, () => Keypair.random()) as [
  Keypair, Keypair, Keypair, Keypair, Keypair,
];

console.log("Making and funding throwaway keys");
await Promise.all([admin, issuer, keeper, ownerOne, ownerTwo].map((key) => net.server.fundAddress(key.publicKey())));

console.log("Uploading contract code");
const code: Record<string, Uint8Array> = {};
for (const name of CONTRACT_FILES) {
  const wasm = readFileSync(new URL(`../../wasm/${name}.wasm`, import.meta.url));
  await net.send(admin, Operation.uploadContractWasm({ wasm }), `upload of ${name}`);
  code[name] = hash(wasm);
  wasmSha256[name] = Buffer.from(code[name]).toString("hex");
}

console.log("Deploying a Blend v2 pool");
const contracts = await deployPool();
for (const [name, id] of Object.entries(contracts)) console.log(`  ${name} ${id}`);

console.log("Opening two loans: 8,000 XLM lent, 560 USDC borrowed");
await acceptUsdc(net, keeper, issuer.publicKey());
const loans: Loan[] = [];
for (const owner of [ownerOne, ownerTwo]) {
  loans.push(await openLoan(net, { owner, keeper, contracts, accountCode: code.warden_account! }));
}
const [first, second] = loans as [Loan, Loan];

console.log("\nA thief has the bot's key");
const thief = keeper.publicKey();
const tries = attempts(contracts, thief, first.account);
succeeded("A0", `Plain rule: ${tries[0]!.what}`, await net.trySend(first.account, first.plainRule, keeper, tries[0]!));
for (const attempt of tries.filter((t) => t.id !== "repay")) {
  refused(attempt.id, `BlendWarden: ${attempt.what}`, await net.trySend(first.account, first.guardedRule, keeper, attempt));
}
const tooMuch = { request_type: REQUEST.repay, address: contracts.usdc, amount: USDC_LIMIT + 1n };
refused("limit", "BlendWarden: Repay more than the limit", await net.trySend(first.account, first.guardedRule, keeper, {
  contract: contracts.pool,
  functionName: "submit_with_allowance",
  args: submitArgs(first.account, first.account, [tooMuch]),
}));

console.log("\nThe XLM price falls from $0.120 to $0.105");
await setXlmPrice(1_050_000n);
await keeperRound("P1", first);

console.log("\nThe price falls to $0.095 and someone starts to liquidate the second loan");
await setXlmPrice(950_000n);
const { pool, usdc, xlm } = contracts;
await net.invoke(admin, pool, "new_auction", [u32(0), address(second.account), list(address(usdc)), list(address(xlm)), u32(50)]);
steps.push({ id: "L1", what: "A liquidation auction starts. Anyone may do this.", hash: net.lastHash });
await keeperRound("P2", second);

// Healthy again, so that visitors of the web page can open loans of their own.
await setXlmPrice(1_200_000n);

const report: Report = { network: "testnet", createdAt, contracts, usdcIssuer: issuer.publicKey(), wasmSha256, loans, steps };
const file = new URL("../../deployments/testnet.json", import.meta.url);
mkdirSync(new URL(".", file), { recursive: true });
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
console.log("\nSaved to deployments/testnet.json. Check it with: npm run verify");

async function keeperRound(id: string, { account, guardedRule }: Loan): Promise<void> {
  const target = { rpcUrl: net.url, networkPassphrase: Networks.TESTNET, pool: contracts.pool, guard: contracts.blendGuard };
  const chain = new Chain({ ...target, account, ruleId: guardedRule }, keeper);
  const decision = plan(await chain.snapshot(), THRESHOLDS);
  if (decision.requests.length === 0) throw new Error(`${id}: the keeper decided "${decision.reason}" and did nothing.`);
  const sent = await chain.submit(decision.requests);
  const after = plan(await chain.snapshot(), THRESHOLDS);
  succeeded(id, `The bot: ${decision.reason.replaceAll("_", " ")}. Health ${health(decision.healthBefore)} to ${health(after.healthBefore)}`, sent);
}

function succeeded(id: string, what: string, result: SendResult): void {
  if (result.status === "refused") throw new Error(`${id} should have worked: ${result.error}`);
  steps.push({ id, what, hash: result.hash });
  console.log(`  ${id.padEnd(8)} ${what}\n           https://stellar.expert/explorer/testnet/tx/${result.hash}`);
}

function refused(id: string, what: string, result: SendResult): void {
  if (result.status === "sent") throw new Error(`${id} went through and must not have: ${result.hash}`);
  steps.push({ id, what, error: result.error });
  console.log(`  ${id.padEnd(8)} ${what}\n           refused: ${result.error}`);
}

function health(value: bigint | null): string {
  return value === null ? "none" : (Number(value) / Number(SCALE)).toFixed(3);
}

async function setXlmPrice(price: bigint): Promise<void> {
  await net.invoke(admin, contracts.oracle, "set_price", [address(contracts.xlm), i128(price)]);
}

/** A Blend v2 pool like the mainnet one, with two test tokens and a price feed we control. */
async function deployPool(): Promise<Contracts> {
  const usdcAsset = new Asset("USDC", issuer.publicKey());
  const blndAsset = new Asset("BLND", issuer.publicKey());
  const me = address(admin.publicKey());
  const pay = (asset: Asset, amount: string) =>
    Operation.payment({ source: issuer.publicKey(), destination: admin.publicKey(), asset, amount });
  await net.sendClassic(
    admin,
    [
      Operation.changeTrust({ asset: usdcAsset }),
      Operation.changeTrust({ asset: blndAsset }),
      pay(usdcAsset, "10100000"),
      pay(blndAsset, "2100000"),
    ],
    [admin, issuer],
  );
  await net.send(admin, Operation.createStellarAssetContract({ asset: usdcAsset }), "USDC contract");
  await net.send(admin, Operation.createStellarAssetContract({ asset: blndAsset }), "BLND contract");
  const [usdc, blnd, xlm] = [usdcAsset, blndAsset, Asset.native()].map((a) => a.contractId(Networks.TESTNET)) as [string, string, string];

  const oracle = await net.deploy(admin, code.demo_oracle!, [me]);
  await net.invoke(admin, oracle, "set_price", [address(usdc), i128(ONE)]);
  await net.invoke(admin, oracle, "set_price", [address(xlm), i128(1_200_000n)]);

  const comet = await net.deploy(admin, code.comet!, []);
  await net.invoke(admin, comet, "init", [
    me,
    list(address(blnd), address(usdc)),
    list(i128((ONE * 8n) / 10n), i128((ONE * 2n) / 10n)),
    list(i128(1_000n * ONE), i128(25n * ONE)),
    i128(30_000n),
  ]);
  const mostPaid = list(i128(2_000_000n * ONE), i128(50_000n * ONE));
  await net.invoke(admin, comet, "join_pool", [i128(199_900n * ONE), mostPaid, me]);

  // The factory and the backstop each need the other's address first.
  const backstopSalt = randomSalt();
  const backstop = contractId(admin, backstopSalt);
  const factoryInit = struct({ backstop: address(backstop), blnd_id: address(blnd), pool_hash: bytes(code.pool!) });
  const factory = await net.deploy(admin, code.pool_factory!, [factoryInit]);
  // Emissions stay off, so nothing ever calls the emitter. Our own address fills its place.
  await net.deploy(admin, code.backstop!, [address(comet), me, address(blnd), address(usdc), address(factory), list()], backstopSalt);

  const deployed = await net.invoke(admin, factory, "deploy", [
    me, text("BlendWarden demo"), bytes(randomSalt()), address(oracle), u32(1_000_000), u32(4), i128(ONE),
  ]);
  const pool = scValToNative(deployed) as string;
  for (const [index, [asset, factor]] of ([[usdc, 9_500_000], [xlm, 7_500_000]] as const).entries()) {
    await net.invoke(admin, pool, "queue_set_reserve", [address(asset), reserve(index, factor)]);
    await net.invoke(admin, pool, "set_reserve", [address(asset)]);
  }
  await net.invoke(admin, backstop, "deposit", [me, address(pool), i128(50_000n * ONE)]);
  await net.invoke(admin, pool, "set_status", [u32(3)]);
  await net.invoke(admin, pool, "update_status", []);
  await net.invoke(admin, pool, "set_status", [u32(0)]);
  // Enough to lend 560 USDC to thousands of visitors.
  const lend = requestsToScVal([{ request_type: 0, address: usdc, amount: 10_000_000n * ONE }]);
  await net.invoke(admin, pool, "submit", [me, me, me, lend]);

  const blendGuard = await net.deploy(admin, code.blend_guard!, []);
  console.log(`  pool ${short(pool)} is open`);
  return { pool, oracle, usdc, xlm, blendGuard };
}

/** Rates and factors of the mainnet Fixed v2.1 pool, read on 2026-12-15. */
function reserve(index: number, reserveFactor: number): xdr.ScVal {
  const numbers = {
    decimals: 7, c_factor: reserveFactor, l_factor: reserveFactor, util: 7_500_000, max_util: 9_500_000,
    r_base: 100_000, r_one: 500_000, r_two: 5_000_000, r_three: 15_000_000, reactivity: 20, index,
  };
  const fields = Object.fromEntries(Object.entries(numbers).map(([name, n]) => [name, u32(n)]));
  return struct({ ...fields, supply_cap: i128(100_000_000n * ONE), enabled: bool(true) });
}
