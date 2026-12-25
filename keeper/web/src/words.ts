/** Every sentence the page puts together from numbers and answers. Pure, so that it can be tested without a browser. */

import type { Attempt } from "../../demo/attempts.ts";
import type { Step } from "../../demo/report.ts";
import { type Holding, type Plan, REQUEST, type Reason, type Request, SCALE } from "../../src/plan.ts";
import type { Outcome, Passes, Refused, Trouble } from "../../src/send.ts";

export interface Said {
  /** Good or bad news for the owner of the loan. "plain" is neither. */
  tone: "good" | "bad" | "plain";
  lead: string;
  rest: string;
}

/** What to call a token, by its address. */
export type Tokens = Record<string, Pick<Holding, "symbol" | "decimals">>;

const say = (tone: Said["tone"], lead: string, ...rest: string[]): Said => ({ tone, lead, rest: rest.join(" ") });
const closed = (text: string): string => (text.endsWith(".") ? text : `${text}.`);

/** Rounded down, so 1.098 never reads as the 1.10 at which the bot still waits. */
export const healthText = (health: bigint): string => (Number((health * 100n) / SCALE) / 100).toFixed(2);

export function amountText(units: bigint, decimals: number): string {
  const amount = Number(units) / 10 ** decimals;
  return amount.toLocaleString("en", { maximumFractionDigits: amount < 0.01 ? decimals : 2 });
}

type Idle = Exclude<Reason, "repay" | "repay_and_cancel_auction">;

/** Why the bot sends nothing. */
export function whyIdle({ reason, healthBefore, missing }: Plan, trigger: bigint, tokens: Tokens): Said {
  const lacking = missing.map(({ asset, amount }) => tokenText(amount, asset, tokens)).join(" and ");
  const stuck = "The bot can do nothing now.";
  const reasons: Record<Idle, [lead: string, rest: string]> = {
    healthy: ["The bot waits.", `The loan’s health is ${healthText(healthBefore ?? 0n)}, and the bot acts below ${healthText(trigger)}.`],
    no_debt: ["The bot has nothing to do.", "The loan has no debt."],
    pool_not_usable: [stuck, "The pool is not open yet, so it takes no repayments."],
    auction_locked_by_pool_status: [stuck, "A liquidation is running, and the pool does not allow anyone to cancel it at the moment."],
    budget_too_small: [
      stuck,
      `What it may use is too little to help. It would have to repay ${lacking} on top of that to bring health back to ${healthText(trigger)}.`,
    ],
    no_free_collateral: [
      stuck,
      "Its call has to end by taking 0.0000001 of a token out of the loan, and the pool has lent out every such token.",
    ],
    loan_too_small: [
      stuck,
      "The collateral is worth less than this pool accepts for any debt. The bot may neither add enough nor repay everything.",
    ],
  };
  return say("plain", ...reasons[reason as Idle]);
}

/** What the bot would do if XLM lost `drop` percent. */
export function forecast(plan: Plan, drop: number, trigger: bigint, tokens: Tokens): Said & { start: string } {
  const { requests, healthBefore, healthAfter } = plan;
  const start = `XLM down ${drop}%: ${healthBefore === null ? "nothing is owed" : `health ${healthText(healthBefore)}`}.`;
  if (requests.length === 0) return { start, ...whyIdle(plan, trigger, tokens) };
  const effect = healthAfter === null ? "That pays off the whole debt." : `That brings health to ${healthText(healthAfter)}.`;
  return { start, ...say("plain", `The bot would ${deeds(requests, tokens, "would")}.`, effect, "The account needs that much to spare.") };
}

/** What became of the bot's call. `after` is the new health, or undefined when it could not be read. */
export function botReport(plan: Plan, outcome: Outcome, tokens: Tokens, after?: bigint | null): Said {
  if (outcome.status === "refused") {
    const trace = outcome.hash ? "The call is on the ledger, but it changed nothing." : "Nothing was sent.";
    return say("bad", "Refused.", closed(outcome.error), trace);
  }
  if (outcome.status === "trouble") return troubleReport(outcome);

  const before = `Health was ${healthText(plan.healthBefore ?? 0n)}`;
  const did = `The bot ${deeds(plan.requests, tokens, "did")}. Blend checked the loan at the end of the same call.`;
  const all = plan.reachesTarget ? did : `${did} A limit kept it from reaching its aim.`;
  if (after === undefined) return say("good", "The call went through.", `${before} before.`, "The new health could not be read.", all);
  if (after === null) return say("good", `${before}. Now nothing is owed.`, all);
  return say("good", `Health went from ${healthText(plan.healthBefore ?? 0n)} to ${healthText(after)}.`, all);
}

function troubleReport({ error, fate }: Trouble): Said {
  switch (fate) {
    case "open":
      return say(
        "plain",
        "The bot sent its call, but no answer came back.",
        closed(error),
        "Press the button again, and the bot looks for it before it does anything else.",
      );
    case "dropped":
      return say("plain", "The call did not get onto the ledger.", closed(error), "Nothing changed. You can press the button again.");
    case "failed":
      return say("plain", "The call failed on the ledger.", closed(error), "Nothing changed.");
    case "unknown":
      return say("plain", "Nobody knows if the last call landed.", closed(error), "It cannot land any more. Look at the loan above before you go on.");
    default:
      return say("plain", "No clear answer from the test network.", closed(error), "Nothing was sent.");
  }
}

/** The bot could not even read the loan. */
export const roundStopped = (error: string): Said =>
  say("plain", "The bot stopped before it could decide.", closed(error), "Nothing was sent.");

/** What the network says to one attempt with the bot's key. */
export function attemptAnswer(
  { ifItWorks, refusedWith }: Pick<Attempt, "ifItWorks" | "refusedWith">,
  answer: Pick<Passes, "status"> | Refused | Trouble,
): Said {
  const helpsOwner = refusedWith === undefined;
  if (answer.status === "passes") return say(helpsOwner ? "good" : "bad", "Goes through.", ifItWorks);
  if (answer.status === "refused") return say(helpsOwner ? "bad" : "good", "Refused.", closed(answer.error));
  return say("plain", "No clear answer from the test network.", "This says nothing about the rule.", closed(answer.error));
}

/** How a recorded step of the demo ended. */
export function stepAnswer({ outcome, error = "" }: Pick<Step, "outcome" | "error">): Said {
  if (outcome === "sent") return say("plain", "Went through.");
  if (outcome === "failed") return say("good", "Failed on the ledger.", closed(error));
  return say("good", "Refused before it was sent.", closed(error));
}

export function fallAnswer(limit: number | null): string {
  if (limit === null) return "A fall in XLM alone would not put this loan at risk.";
  return limit <= 0 ? "This loan can be liquidated now." : `It can be liquidated once XLM falls ${limit.toFixed(1)}%.`;
}

export function loanSummary(loan: Record<"collateral" | "debt", Holding[]>, health: bigint, tokens: Tokens): string {
  const listed = (holdings: Holding[]) => holdings.map((h) => tokenText(h.amount, h.asset, tokens)).join(", ") || "nothing";
  return `Lent: ${listed(loan.collateral)}. Owed: ${listed(loan.debt)}. Health now: ${healthText(health)}.`;
}

export const openingStopped = (error: string): Said =>
  say("bad", "Not finished.", closed(error), "What is done stays done. Press the button to go on from here.");

const DEEDS: Record<number, { did: string; would: string; job: string }> = {
  [REQUEST.repay]: { did: "repaid", would: "repay", job: "" },
  [REQUEST.supplyCollateral]: { did: "added", would: "add", job: " as collateral" },
};
const CANCELLED = { did: "cancelled the liquidation", would: "cancel the liquidation" };

/** What the requests do for the loan. The one that only makes Blend check the loan is left out. */
function deeds(requests: Request[], tokens: Tokens, tense: "did" | "would"): string {
  return requests
    .flatMap(({ request_type, address, amount }) => {
      if (request_type === REQUEST.cancelAuction) return [CANCELLED[tense]];
      const deed = DEEDS[request_type];
      return deed ? [`${deed[tense]} ${tokenText(amount, address, tokens)}${deed.job}`] : [];
    })
    .join(" and ");
}

function tokenText(units: bigint, asset: string, tokens: Tokens): string {
  const { symbol, decimals } = tokens[asset]!;
  return `${amountText(units, decimals)} ${symbol}`;
}
