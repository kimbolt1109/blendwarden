/** The table in which the visitor plays the thief: each attempt under both rules. */

import { type Attempt, attempts } from "../../demo/attempts.ts";
import { demoLimits } from "../../demo/loan.ts";
import { Testnet } from "../../demo/testnet.ts";
import { byId, el, onClick, spoken } from "./dom.ts";
import type { OpenLoan } from "./loan.ts";
import { amountText } from "../../demo/deeds.ts";
import { attemptAnswer } from "./words.ts";

const RULES = { plainRule: "Plain rule", guardedRule: "BlendWarden rule" } as const;

export function showAttempts(open: OpenLoan): void {
  const { contracts, loan, bot } = open;
  const heading = (name: string) => el("th", { scope: "col" }, name);
  const head = el("tr", {}, heading("What you try with the bot’s key"), ...Object.values(RULES).map(heading));
  const rows = attempts(contracts, bot.publicKey(), loan.account).map((attempt) => rowOf(attempt, open));
  byId("attempts").replaceChildren(el("table", {}, el("thead", {}, head), el("tbody", {}, ...rows)));

  const taken = demoLimits(contracts).map(({ symbol, repay = 0n, collateral = 0n }) => `${amountText(repay + collateral, 7)} ${symbol}`);
  byId("most").textContent = taken.join(" and ");
  byId("risk").hidden = false;
}

function rowOf(attempt: Attempt, open: OpenLoan): HTMLTableRowElement {
  const button = el("button", { type: "button" }, "Try it", el("span", { class: "unseen" }, `: ${attempt.what}`));
  const plain = el("td", { "data-label": RULES.plainRule });
  const guarded = el("td", { "data-label": RULES.guardedRule });
  onClick(button, async () => {
    const answers = await Promise.all([ask(attempt, open, "plainRule", plain), ask(attempt, open, "guardedRule", guarded)]);
    byId("said").textContent = answers.join(" ");
  });
  return el("tr", {}, el("th", { scope: "row" }, el("span", {}, attempt.what), button), plain, guarded);
}

/** Fills the cell and gives the same answer as one line, for those who hear the page. */
async function ask(attempt: Attempt, { network, loan, bot }: OpenLoan, rule: keyof typeof RULES, cell: HTMLElement): Promise<string> {
  cell.className = "";
  cell.replaceChildren("Asking the network…");
  const signing = { account: loan.account, ruleId: loan[rule], signer: bot };
  const said = attemptAnswer(attempt, await new Testnet(network).simulateAs(signing, attempt));
  cell.className = said.tone;
  cell.replaceChildren(...spoken(said));
  return `${RULES[rule]}: ${said.lead} ${said.rest}`;
}
