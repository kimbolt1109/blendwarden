/** Opens a test loan with keys made in this tab, and gives the bot's key its two rules. */

import { Keypair } from "@stellar/stellar-sdk";
import { type NewBot, type RunStep, acceptUsdc, addPlainRule, demoLimits, installGuard, openLoan, ownerOf } from "../../demo/loan.ts";
import type { Loan, Report } from "../../demo/report.ts";
import { Testnet } from "../../demo/testnet.ts";
import { messageOf } from "../../src/errors.ts";
import type { Network } from "../../src/network.ts";
import type { Outbox } from "../../src/send.ts";
import { byId, el, onClick, spoken, transactionLink } from "./dom.ts";
import { openingStopped } from "./words.ts";

export interface OpenLoan {
  network: Network;
  contracts: Report["contracts"];
  loan: Loan;
  bot: Keypair;
}

export function startOpening(network: Network, report: Report, onOpen: (open: OpenLoan) => void): void {
  const button = byId<HTMLButtonElement>("open");
  const progress = byId("progress");
  const stopped = byId("stopped");
  const step = rememberingSteps(network, (what, hash) => progress.append(el("li", {}, hash ? transactionLink(hash, what) : what)));
  const [owner, bot] = [Keypair.random(), Keypair.random()];

  button.hidden = false;
  onClick(button, async () => {
    button.textContent = "Opening your loan…";
    stopped.replaceChildren();
    try {
      const loan = await open(step, report, owner, bot);
      showKey(button, bot);
      onOpen({ network, contracts: report.contracts, loan, bot });
    } catch (error) {
      stopped.replaceChildren(...spoken(openingStopped(messageOf(error))));
      button.textContent = "Continue";
    }
  });
}

async function open(step: RunStep, { contracts, usdcIssuer, wasmSha256 }: Report, owner: Keypair, bot: Keypair): Promise<Loan> {
  await Promise.all([
    step("Your key funded with test XLM", (net) => net.fund(owner.publicKey())),
    step("The bot's key funded with test XLM", (net) => net.fund(bot.publicKey())),
  ]);
  await step("The bot's key can hold test USDC, so that a theft would arrive", (net) => acceptUsdc(net, bot, usdcIssuer));
  const account = await openLoan(step, { owner, contracts, accountCode: wasmSha256.warden_account! });
  const setup: NewBot = { owner: ownerOf(account, owner), bot: bot.publicKey(), ...contracts };
  const plainRule = await addPlainRule(step, setup);
  const guardedRule = await installGuard(step, setup, demoLimits(contracts));
  return { account, plainRule, guardedRule };
}

function showKey(button: HTMLButtonElement, bot: Keypair): void {
  const tag = byId("tag");
  const hadFocus = document.activeElement === button;
  byId("key").textContent = bot.secret();
  tag.hidden = false;
  button.hidden = true;
  if (hadFocus) tag.focus({ preventScroll: true });
}

/** Does each step once. After trouble, the finished ones keep their result and an open transaction is looked up first. */
function rememberingSteps(network: Network, onDone: (what: string, hash: string) => void): RunStep {
  const steps = new Map<string, Promise<unknown>>();
  const outboxes = new Map<string, Outbox>();
  const run = async (what: string, work: (net: Testnet) => Promise<unknown>) => {
    const outbox = outboxes.get(what) ?? {};
    outboxes.set(what, outbox);
    const net = new Testnet(network, outbox);
    try {
      const result = await work(net);
      onDone(what, net.lastHash);
      return result;
    } catch (error) {
      steps.delete(what);
      throw error;
    }
  };
  return <T>(what: string, work: (net: Testnet) => Promise<T>) => {
    const running = steps.get(what) ?? run(what, work);
    steps.set(what, running);
    return running as Promise<T>;
  };
}
