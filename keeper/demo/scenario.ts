/**
 * The whole story, from nothing: deploys Blend v2 and BlendWarden, opens two loans,
 * steals under a plain rule, fails to steal under BlendWarden's, and rescues both
 * loans as the price falls. On the way, Blend itself stops a repayment that is too
 * small to make the loan healthy.
 */

import type { Keypair } from "@stellar/stellar-sdk";
import { Chain } from "../src/chain.ts";
import type { Network } from "../src/network.ts";
import { REQUEST, SCALE, oneUnitBack, plan } from "../src/plan.ts";
import { USUAL_THRESHOLDS } from "../src/settings.ts";
import { address, i128, list, u32 } from "../src/scval.ts";
import { hasFailed, isSent } from "../src/send.ts";
import { type Attempt, attempts, expectRefusal, submitCall } from "./attempts.ts";
import { type Tokens, deeds } from "./deeds.ts";
import { START_PRICE, deployPool, makeKeys, uploadCode } from "./deploy.ts";
import { type NewBot, type RunStep, USDC_LIMIT, acceptUsdc, addPlainRule, demoLimits, installGuard, openLoan, ownerOf } from "./loan.ts";
import type { Progress } from "./progress.ts";
import type { Contracts, Loan, Report, Step } from "./report.ts";
import { type Call, type Signing, Testnet } from "./testnet.ts";

/** A call that has to be refused with this code. */
type Forbidden = Call & { id: string; what: string; refusedWith: number };

export async function runDemo(network: Network, progress: Progress, say: (line: string) => void): Promise<Report> {
  const step: RunStep = (what, work) => progress.step(what, (outbox) => work(new Testnet(network, outbox)));
  /** For the long way to the first theft: a line for each finished step shows that the demo gets ahead. */
  const setUp: RunStep = async (what, work) => {
    const result = await step(what, work);
    say(`  ${what}`);
    return result;
  };
  const stepsOf = (part: string): RunStep => (what, work) => setUp(`${part}: ${what}`, work);
  const steps: Step[] = [];
  const record = (entry: Step): void => {
    steps.push(entry);
    say(`  ${entry.id.padEnd(9)} ${entry.what}`);
    if (entry.error) say(`            ${entry.outcome === "failed" ? "failed on the ledger" : "refused"}: ${entry.error}`);
    if (entry.hash) say(`            https://stellar.expert/explorer/testnet/tx/${entry.hash}`);
  };

  await network.awake();
  say("Making and funding throwaway keys");
  const { admin, issuer, keeper, ownerOne, ownerTwo } = await makeKeys(setUp, ["admin", "issuer", "keeper", "ownerOne", "ownerTwo"]);

  say("Uploading contract code");
  const wasmSha256 = await uploadCode(setUp, admin);

  say("Deploying a Blend v2 pool");
  const contracts = await deployPool(setUp, { admin, issuer, code: wasmSha256 });
  for (const [name, id] of Object.entries(contracts)) say(`  ${name} ${id}`);

  say("Opening two loans: 8,000 XLM lent, 560 USDC borrowed");
  await setUp("Keeper accepts USDC", (net) => acceptUsdc(net, keeper, issuer.publicKey()));
  const openBoth = async (part: string, owner: Keypair): Promise<Loan> => {
    const account = await openLoan(stepsOf(part), { owner, contracts, accountCode: wasmSha256.warden_account! });
    const setup: NewBot = { owner: ownerOf(account, owner), bot: keeper.publicKey(), ...contracts };
    const plainRule = await addPlainRule(stepsOf(part), setup);
    return { account, plainRule, guardedRule: await installGuard(stepsOf(part), setup, demoLimits(contracts)) };
  };
  const first = await openBoth("Loan 1", ownerOne);
  const second = await openBoth("Loan 2", ownerTwo);

  say("\nA thief has the bot's key");
  const plain: Signing = { account: first.account, ruleId: first.plainRule, signer: keeper };
  const guarded: Signing = { ...plain, ruleId: first.guardedRule };
  const triesOn = ({ account }: Loan) =>
    Object.fromEntries(attempts(contracts, keeper.publicKey(), account).map((a) => [a.id, a])) as Record<Attempt["id"], Attempt>;
  const tries = triesOn(first);
  const sent = async (part: Step["part"], id: string, what: string, work: (net: Testnet) => Promise<unknown>): Promise<void> => {
    const hash = await step(id, async (net) => {
      await work(net);
      return net.lastHash;
    });
    record({ id, part, what, outcome: "sent", hash });
  };
  await sent("theft", "A0", `Plain rule: ${tries.steal.what}`, (net) => net.invokeAs(plain, tries.steal));
  record(await step("A1", (net) => stealOnLedger(net, guarded, tries)));
  /** Records that this call is refused, and stops the demo if it is not. The error says who refused it. */
  const refuse = async (part: Step["part"], signing: Signing, { id, what, refusedWith, ...call }: Forbidden): Promise<void> => {
    const { code, error } = await step(`Attack ${id}`, async (net) => expectRefusal(what, refusedWith, await net.simulateAs(signing, call)));
    record({ id, part, what, outcome: "refused", code, error });
  };
  const { steal: _, ...others } = tries;
  for (const { refusedWith, ...attempt } of Object.values(others)) {
    if (refusedWith !== undefined) await refuse("attempt", guarded, { ...attempt, refusedWith });
  }
  const tooMuch = [{ request_type: REQUEST.repay, address: contracts.usdc, amount: USDC_LIMIT + 1n }, oneUnitBack(contracts.xlm)];
  const overLimit = { id: "limit", what: "Repay more than the limit", refusedWith: 4211 };
  await refuse("attempt", guarded, { ...overLimit, ...submitCall(contracts.pool, first.account, tooMuch) });

  const setXlmPrice = (price: bigint) => (net: Testnet) =>
    net.invoke(admin, contracts.oracle, "set_price", [address(contracts.xlm), i128(price)]);
  const tokens: Tokens = { [contracts.usdc]: { symbol: "USDC", decimals: 7 }, [contracts.xlm]: { symbol: "XLM", decimals: 7 } };
  const rescue = async (id: string, { account, guardedRule: ruleId }: Loan): Promise<void> => {
    const target = { pool: contracts.pool, guard: contracts.blendGuard, account, ruleId };
    const look = async () => plan(await new Chain(network, target, keeper).snapshot(), USUAL_THRESHOLDS);
    const decision = await step(`${id} decision`, async () => {
      const decided = await look();
      if (decided.requests.length === 0) throw new Error(`${id}: the bot decided "${decided.reason}" and did nothing.`);
      return decided;
    });
    const hash = await step(id, async (net) => {
      const submit = () => new Chain(network, target, keeper, net.outbox).submit(decision.requests);
      return (await net.land(id, submit, isSent)).hash;
    });
    const after = await step(`${id} health`, async () => (await look()).healthBefore);
    const did = deeds(decision.requests, tokens, "did");
    const what = `The bot ${did}. Health went from ${readable(decision.healthBefore)} to ${readable(after)}.`;
    record({ id, part: "rescue", what, outcome: "sent", hash });
  };

  say("\nThe bot has to work");
  await sent("rescue", "fall", "The XLM price falls from $0.120 to $0.105.", setXlmPrice(1_050_000n));
  await rescue("P1", first);

  await sent("rescue", "crash", "The price falls to $0.095. Now anyone may start to liquidate the second loan.", setXlmPrice(950_000n));
  // This is within BlendWarden's limits. But the last request makes Blend look at the loan, and Blend says no.
  const tooLittle = { id: "small", what: "Repay only 10 USDC, too little to make the loan healthy", refusedWith: 1205 };
  await refuse("rescue", { account: second.account, ruleId: second.guardedRule, signer: keeper }, { ...triesOn(second).repay, ...tooLittle });
  await sent("rescue", "L1", "A liquidation auction starts. Anyone may do this.", (net) =>
    net.invoke(admin, contracts.pool, "new_auction", auctionOf(contracts, second.account)));
  await rescue("P2", second);

  // Healthy again, so that visitors of the web page can open loans of their own.
  await step("Price recovers", setXlmPrice(START_PRICE));

  return {
    network: "testnet",
    createdAt: new Date().toISOString(),
    contracts,
    usdcIssuer: issuer.publicKey(),
    wasmSha256,
    loans: [first, second],
    steps,
  };
}

/** The theft that A0 just got away with, now under BlendWarden's rule. The simulation would stop it, so it goes around that. */
async function stealOnLedger(net: Testnet, guarded: Signing, { steal, repay }: Record<"steal" | "repay", Attempt>): Promise<Step> {
  const outcome = await net.land("A1", () => net.sendUnchecked(guarded, steal, repay), hasFailed);
  const what = `BlendWarden: ${steal.what}, sent to the ledger anyway`;
  const { hash, error } = outcome;
  if (outcome.status === "trouble") return { id: "A1", part: "theft", what, outcome: "failed", hash, error };
  return { id: "A1", part: "theft", what, outcome: "failed", hash, ...expectRefusal(steal.what, steal.refusedWith!, outcome) };
}

function auctionOf({ usdc, xlm }: Contracts, account: string) {
  return [u32(0), address(account), list(address(usdc)), list(address(xlm)), u32(50)];
}

function readable(health: bigint | null): string {
  return health === null ? "none" : (Number(health) / Number(SCALE)).toFixed(3);
}
