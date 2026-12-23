/**
 * The whole story on public testnet, from nothing: makes throwaway keys, deploys
 * Blend v2 and BlendWarden, opens three loans, steals from the one without the
 * guard, fails to steal from the one with it, and rescues two falling loans.
 *
 *   npm run demo        about six minutes, writes deployments/testnet.json
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  hash,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { CallToAuthorize } from "../src/authorize.ts";
import { Chain, requestsToScVal, short } from "../src/chain.ts";
import { REQUEST, SCALE, plan } from "../src/plan.ts";
import { address, bool, byAddress, bytes, i128, list, struct, symbol, text, u32 } from "../src/scval.ts";
import { type SendResult, signedCall, simulateAndSend } from "../src/send.ts";
import { BORROW, ONE, attempts, submitArgs } from "./attempts.ts";
import { demoKeeper } from "./keeper-key.ts";
import type { Loan, Report, Step } from "./report.ts";

const RPC_URL = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const USDC_CAP = 300n * ONE;
const XLM_CAP = 500n * ONE;
/** About two months. */
const VALID_LEDGERS = 1_000_000;
const THRESHOLDS = { trigger: (SCALE * 11n) / 10n, target: (SCALE * 5n) / 4n };

const server = new rpc.Server(RPC_URL);
const steps: Step[] = [];
const wasmSha256: Report["wasmSha256"] = {};
const createdAt = new Date().toISOString();
const keeper = demoKeeper();
const [admin, issuer, owner, thief] = Array.from({ length: 4 }, () => Keypair.random()) as [
  Keypair, Keypair, Keypair, Keypair,
];

console.log("Making and funding throwaway keys");
await Promise.all([admin, issuer, owner, thief].map((key) => server.fundAddress(key.publicKey())));
// The keeper's key is the same in every run, so its account may exist already.
await server.getAccount(keeper.publicKey()).catch(() => server.fundAddress(keeper.publicKey()));

const usdcAsset = new Asset("USDC", issuer.publicKey());
const blndAsset = new Asset("BLND", issuer.publicKey());
await issueTokens();
const usdc = usdcAsset.contractId(PASSPHRASE);
const blnd = blndAsset.contractId(PASSPHRASE);
const xlm = Asset.native().contractId(PASSPHRASE);

console.log("Uploading contract code");
const code: Record<string, Uint8Array> = {};
for (const name of ["comet", "backstop", "pool_factory", "pool", "demo_oracle", "blend_guard", "warden_account"]) {
  const wasm = readFileSync(new URL(`../../wasm/${name}.wasm`, import.meta.url));
  await must(admin, Operation.uploadContractWasm({ wasm }));
  code[name] = hash(wasm);
  wasmSha256[name] = Buffer.from(code[name]).toString("hex");
}

console.log("Deploying a Blend v2 pool");
const oracle = await deploy(admin, "demo_oracle", [address(admin.publicKey())]);
const comet = await deploy(admin, "comet", []);
// The factory and the backstop each need the other's address first.
const [factorySalt, backstopSalt] = [randomBytes(32), randomBytes(32)];
const backstop = contractId(admin, backstopSalt);
const factory = await deploy(
  admin,
  "pool_factory",
  [struct({ backstop: address(backstop), blnd_id: address(blnd), pool_hash: bytes(code.pool!) })],
  factorySalt,
);
await deploy(
  admin,
  "backstop",
  // Emissions stay off, so nothing ever calls the emitter.
  [address(comet), address(admin.publicKey()), address(blnd), address(usdc), address(factory), list()],
  backstopSalt,
);
const me = address(admin.publicKey());
await adminCall(comet, "init", [
  me,
  list(address(blnd), address(usdc)),
  list(i128((ONE * 8n) / 10n), i128((ONE * 2n) / 10n)),
  list(i128(1_000n * ONE), i128(25n * ONE)),
  i128(30_000n),
]);
await adminCall(comet, "join_pool", [i128(199_900n * ONE), list(i128(2_000_000n * ONE), i128(50_000n * ONE)), me]);
await adminCall(oracle, "set_price", [address(usdc), i128(ONE)]);
await setXlmPrice(1_200_000n);

const pool = scValToNative(
  await adminCall(factory, "deploy", [
    me, text("BlendWarden demo"), bytes(randomBytes(32)), address(oracle), u32(1_000_000), u32(4), i128(ONE),
  ]),
) as string;
for (const [index, [asset, factor]] of ([[usdc, 9_500_000], [xlm, 7_500_000]] as const).entries()) {
  await adminCall(pool, "queue_set_reserve", [address(asset), reserve(index, factor)]);
  await adminCall(pool, "set_reserve", [address(asset)]);
}
await adminCall(backstop, "deposit", [me, address(pool), i128(50_000n * ONE)]);
await adminCall(pool, "set_status", [u32(3)]);
await adminCall(pool, "update_status", []);
await adminCall(pool, "set_status", [u32(0)]);
await adminCall(pool, "submit", [me, me, me, requestsToScVal([{ request_type: 0, address: usdc, amount: 5_000n * ONE }])]);

const guard = await deploy(admin, "blend_guard", []);
const contracts = { pool, oracle, usdc, xlm, blendGuard: guard };

console.log("Opening three loans: 10,000 XLM lent, 700 USDC borrowed");
const loans = { unguarded: await openLoan(false), guarded: await openLoan(true), rescued: await openLoan(true) };

console.log("\nA thief has the keeper key");
const [steal] = attempts({ contracts, thief: thief.publicKey() }, loans.unguarded.account);
succeeded("A0", `Without the guard: ${steal!.what}`, await asKeeper(loans.unguarded, steal!));
const guarded = loans.guarded.account;
for (const attempt of attempts({ contracts, thief: thief.publicKey() }, guarded)) {
  if (attempt.id !== "repay") refused(attempt.id, `With the guard: ${attempt.what}`, await asKeeper(loans.guarded, attempt));
}
const overLimit = { request_type: REQUEST.repay, address: usdc, amount: USDC_CAP + 1n };
refused("limit", "With the guard: repay more than the limit", await asKeeper(loans.guarded, {
  contract: pool,
  functionName: "submit_with_allowance",
  args: submitArgs(guarded, guarded, [overLimit]),
}));

console.log("\nThe XLM price falls from $0.120 to $0.105");
await setXlmPrice(1_050_000n);
await keeperRound("P1", loans.guarded);

console.log("\nThe price falls to $0.095 and a liquidation of the third loan starts");
await setXlmPrice(950_000n);
succeeded("L1", "Anyone may start the liquidation auction", await simulateAndSend(server, thief, Operation.invokeContractFunction({
  contract: pool,
  function: "new_auction",
  args: [u32(0), address(loans.rescued.account), list(address(usdc)), list(address(xlm)), u32(50)],
}), PASSPHRASE));
await keeperRound("P2", loans.rescued);

// Healthy again, so visitors of the web page can try the same calls.
await setXlmPrice(1_200_000n);

const report: Report = { network: "testnet", createdAt, contracts, wasmSha256, loans, thief: thief.publicKey(), steps };

const file = new URL("../../deployments/testnet.json", import.meta.url);
mkdirSync(new URL(".", file), { recursive: true });
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
console.log("\nSaved to deployments/testnet.json. Check it with: npm run verify");

async function openLoan(guarded: boolean): Promise<Loan> {
  const account = await deploy(owner, "warden_account", [delegated(owner)]);
  const self = address(account);
  await server.fundAddress(account);
  await adminCall(xlm, "transfer", [me, self, i128(1_000n * ONE)]);
  await adminCall(usdc, "transfer", [me, self, i128(1_000n * ONE)]);

  const until = u32((await server.getLatestLedger()).sequence + VALID_LEDGERS);
  await ownerCall(account, xlm, "approve", [self, address(pool), i128(10_000n * ONE + XLM_CAP), until]);
  await ownerCall(account, usdc, "approve", [self, address(pool), i128(USDC_CAP), until]);
  await ownerCall(account, pool, "submit_with_allowance", [self, self, self, requestsToScVal([
    { request_type: REQUEST.supplyCollateral, address: xlm, amount: 10_000n * ONE },
    { request_type: BORROW, address: usdc, amount: 700n * ONE },
  ])]);

  const params = struct({
    pool: address(pool),
    caps: byAddress({ [usdc]: i128(USDC_CAP), [xlm]: i128(XLM_CAP) }),
    max_requests: u32(4),
    allow_claim: bool(true),
  });
  const rule = await ownerCall(account, account, "add_context_rule", [
    list(symbol("CallContract"), address(pool)),
    text("BlendWarden"),
    until,
    list(delegated(keeper)),
    byAddress(guarded ? { [guard]: params } : {}),
  ]);
  return { account, ruleId: (scValToNative(rule) as { id: number }).id };
}

async function keeperRound(id: string, loan: Loan): Promise<void> {
  const chain = new Chain({ rpcUrl: RPC_URL, networkPassphrase: PASSPHRASE, pool, guard, ...loan }, keeper);
  const decision = plan(await chain.snapshot(), THRESHOLDS);
  if (decision.requests.length === 0) throw new Error(`${id}: the keeper decided "${decision.reason}" and did nothing.`);
  const sent = await chain.submit(decision.requests);
  const after = plan(await chain.snapshot(), THRESHOLDS);
  succeeded(id, `Keeper: ${decision.reason.replaceAll("_", " ")}, health ${factor(decision.healthBefore)} to ${factor(after.healthBefore)}`, sent);
}

async function asKeeper({ account, ruleId }: Loan, call: Pick<CallToAuthorize, "contract" | "functionName" | "args">): Promise<SendResult> {
  const { contract, functionName, args } = call;
  const operation = await signedCall(server, { account, ruleId, contract, functionName, args }, keeper, PASSPHRASE);
  return simulateAndSend(server, keeper, operation, PASSPHRASE);
}

async function ownerCall(account: string, contract: string, functionName: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
  const operation = await signedCall(server, { account, ruleId: 0, contract, functionName, args }, owner, PASSPHRASE);
  return must(owner, operation, functionName);
}

async function adminCall(contract: string, name: string, args: xdr.ScVal[]): Promise<xdr.ScVal> {
  return must(admin, Operation.invokeContractFunction({ contract, function: name, args }), name);
}

async function must(source: Keypair, operation: xdr.Operation, name = "transaction"): Promise<xdr.ScVal> {
  return value(name, await simulateAndSend(server, source, operation, PASSPHRASE));
}

function value(name: string, result: SendResult): xdr.ScVal {
  if (result.status === "refused") throw new Error(`Setup failed at ${name}: ${result.error}`);
  return result.value ?? xdr.ScVal.scvVoid();
}

function succeeded(id: string, what: string, result: SendResult): void {
  if (result.status === "refused") throw new Error(`${id} should have worked: ${result.error}`);
  steps.push({ id, what, hash: result.hash });
  console.log(`  ${id.padEnd(4)} ${what}\n       https://stellar.expert/explorer/testnet/tx/${result.hash}`);
}

function refused(id: string, what: string, result: SendResult): void {
  if (result.status === "sent") throw new Error(`${id} went through and must not have: ${result.hash}`);
  steps.push({ id, what, error: result.error });
  console.log(`  ${id.padEnd(4)} ${what}\n       refused: ${result.error}`);
}

async function deploy(source: Keypair, name: string, constructorArgs: xdr.ScVal[], salt: Uint8Array = randomBytes(32)): Promise<string> {
  const operation = Operation.createCustomContract({
    address: Address.fromString(source.publicKey()),
    wasmHash: code[name]!,
    salt,
    constructorArgs,
  });
  await must(source, operation, `deploy ${name}`);
  const id = contractId(source, salt);
  console.log(`  ${name} ${short(id)}`);
  return id;
}

function contractId(deployer: Keypair, salt: Uint8Array): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(PASSPHRASE)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployer.publicKey()).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return Address.contract(hash(preimage.toXDR())).toString();
}

/** Two test tokens. The admin gets enough to fill the backstop and lend. */
async function issueTokens(): Promise<void> {
  const from = issuer.publicKey();
  const to = admin.publicKey();
  const transaction = new TransactionBuilder(await server.getAccount(to), { fee: "10000", networkPassphrase: PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset: usdcAsset }))
    .addOperation(Operation.changeTrust({ asset: blndAsset }))
    // So that a theft of USDC would really arrive.
    .addOperation(Operation.changeTrust({ asset: usdcAsset, source: thief.publicKey() }))
    .addOperation(Operation.payment({ source: from, destination: to, asset: usdcAsset, amount: "60000" }))
    .addOperation(Operation.payment({ source: from, destination: to, asset: blndAsset, amount: "2001000" }))
    .setTimeout(120)
    .build();
  transaction.sign(admin, issuer, thief);
  const sent = await server.sendTransaction(transaction);
  const result = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`Issuing the tokens ended as ${result.status}.`);
  await must(admin, Operation.createStellarAssetContract({ asset: usdcAsset }), "USDC contract");
  await must(admin, Operation.createStellarAssetContract({ asset: blndAsset }), "BLND contract");
}

async function setXlmPrice(price: bigint): Promise<void> {
  await adminCall(oracle, "set_price", [address(xlm), i128(price)]);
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

function delegated(key: Keypair): xdr.ScVal {
  return list(symbol("Delegated"), address(key.publicKey()));
}

function factor(health: bigint | null): string {
  return health === null ? "none" : (Number(health) / Number(SCALE)).toFixed(2);
}
