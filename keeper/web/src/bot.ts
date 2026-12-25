/** Runs the real bot in this tab, and hands over the settings to run it elsewhere. */

import type { Tokens } from "../../demo/deeds.ts";
import { Chain, type Target } from "../../src/chain.ts";
import { messageOf } from "../../src/errors.ts";
import { type Plan, SCALE, type Thresholds, plan } from "../../src/plan.ts";
import { type Outcome, isOpen, isSent } from "../../src/send.ts";
import { writeSettings } from "../../src/settings.ts";
import { byId, contractLink, el, onClick, spoken, transactionLink } from "./dom.ts";
import type { OpenLoan } from "./loan.ts";
import { type Said, botReport, healthText, roundStopped, whyIdle } from "./words.ts";

/** The bot aims this much higher than the health at which it acts. */
const HEADROOM = SCALE / 10n;

export function showBot({ network, contracts, loan, bot }: OpenLoan): void {
  const target: Target = { pool: contracts.pool, account: loan.account, guard: contracts.blendGuard, ruleId: loan.guardedRule };
  const tokens: Tokens = { [contracts.usdc]: { symbol: "USDC", decimals: 7 }, [contracts.xlm]: { symbol: "XLM", decimals: 7 } };
  const chain = new Chain(network, target, bot);
  const slider = byId<HTMLInputElement>("trigger");
  const report = byId("report");
  const round = rounds(chain, tokens);

  const update = () => {
    const thresholds = thresholdsOf(slider);
    slider.ariaValueText = healthText(thresholds.trigger);
    byId("trigger-text").textContent = healthText(thresholds.trigger);
    byId("aim").textContent = `It then aims for ${healthText(thresholds.target)}.`;
    byId("env").textContent = writeSettings({ rpcUrl: network.url, target, keeper: bot, thresholds });
    byId("copied").textContent = "";
  };
  slider.addEventListener("input", update);
  update();

  onClick(byId<HTMLButtonElement>("run"), async () => {
    report.className = "";
    report.replaceChildren("The bot reads the loan and decides…");
    const { hash, ...said } = await round(thresholdsOf(slider)).catch((error): Report => roundStopped(messageOf(error)));
    report.className = said.tone;
    report.replaceChildren(el("p", {}, ...spoken(said)), ...(hash ? [transactionLink(hash)] : []));
  });

  byId("places").replaceChildren(
    ...place("Your smart account", contractLink(target.account)),
    ...place("The guard contract", contractLink(target.guard)),
    ...place("The number of the bot’s rule", String(target.ruleId)),
  );
  onClick(byId<HTMLButtonElement>("copy"), copySettings);
  byId("rescue").hidden = false;
  byId("settings").hidden = false;
}

type Report = Said & { hash?: string };

/** One round is what the bot does in src/main.ts: look up an open call, read the loan, decide, act. */
function rounds(chain: Chain, tokens: Tokens): (thresholds: Thresholds) => Promise<Report> {
  let last: Plan;
  const tell = async (outcome: Outcome, thresholds: Thresholds): Promise<Report> => {
    const after = isSent(outcome) ? await healthNow(chain, thresholds) : undefined;
    return { ...botReport(last, outcome, tokens, after), hash: outcome.hash };
  };
  return async (thresholds) => {
    const earlier = await chain.settle();
    if (earlier && (isSent(earlier) || isOpen(earlier))) return tell(earlier, thresholds);
    last = plan(await chain.snapshot(), thresholds);
    return last.requests.length > 0 ? tell(await chain.submit(last.requests), thresholds) : whyIdle(last, thresholds.trigger, tokens);
  };
}

/** Undefined when the network does not answer. The bot's call has landed all the same. */
async function healthNow(chain: Chain, thresholds: Thresholds): Promise<bigint | null | undefined> {
  try {
    return plan(await chain.snapshot(), thresholds).healthBefore;
  } catch {
    return undefined;
  }
}

function thresholdsOf(slider: HTMLInputElement): Thresholds {
  const trigger = (BigInt(slider.value) * SCALE) / 100n;
  return { trigger, target: trigger + HEADROOM };
}

const place = (name: string, value: Node | string) => [el("dt", {}, name), el("dd", {}, value)];

async function copySettings(): Promise<void> {
  const env = byId("env");
  const copied = byId("copied");
  try {
    await navigator.clipboard.writeText(env.textContent!);
    copied.textContent = "Copied.";
  } catch {
    getSelection()?.selectAllChildren(env);
    copied.textContent = "This browser does not let the page copy. The settings are selected, so copy them yourself.";
  }
}
