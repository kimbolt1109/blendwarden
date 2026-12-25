/** What will keep the bot from helping, told while there is still time to change it. Pure, like plan.ts. */

import type { Budget } from "./plan.ts";

export interface Readiness {
  ledger: number;
  /** The last ledger in which the bot's rule holds, or null when it has no end. */
  ruleEnds: number | null;
  /** What the bot's own key has, in units of 0.0000001 XLM. */
  feeMoney: bigint;
  budgets: Record<string, Budget>;
}

/** A ledger takes about five seconds. */
const LEDGERS_PER_DAY = 17_280;
const DAYS_AHEAD = 7;
const XLM = 10_000_000;
/**
 * One XLM has to stay in an account. A call costs a few hundredths of an XLM, but the first one
 * after a long rest also pays to bring back the code that the network has archived. For the guard
 * and the account that is about as much as uploading it: 4 XLM on the test network in December 2026.
 */
const LEAST_FEE_MONEY = 10 * XLM;

export const isRuleOver = ({ ledger, ruleEnds }: Pick<Readiness, "ledger" | "ruleEnds">): boolean => ruleEnds !== null && ruleEnds < ledger;

export function warnings({ ledger, ruleEnds, feeMoney, budgets }: Readiness): string[] {
  return [...aboutRule(ledger, ruleEnds), ...Object.entries(budgets).flatMap(aboutToken), ...aboutFees(Number(feeMoney))];
}

function aboutRule(ledger: number, ruleEnds: number | null): string[] {
  if (isRuleOver({ ledger, ruleEnds })) return ["The bot's rule has ended, so it can do nothing. Add a new one with: npm run install-guard"];
  const days = ruleEnds === null ? Infinity : (ruleEnds - ledger) / LEDGERS_PER_DAY;
  if (days > DAYS_AHEAD) return [];
  const when = days < 1 ? "in less than a day" : `in about ${Math.floor(days)} days`;
  return [`The bot's rule ends ${when}. Add a new one with: npm run install-guard`];
}

/** Less than one full call's worth is left. */
function aboutToken([asset, { balance, allowance, repayCap, collateralCap }]: [string, Budget]): string[] {
  const limit = repayCap + collateralCap;
  const left = balance < allowance ? balance : allowance;
  if (left >= limit) return [];
  const why = balance < allowance
    ? "the account holds no more than that."
    : "the pool may take no more than that. The allowance was used or has ended.";
  return [`Only ${(left * 100n) / limit}% of the bot's limit for ${asset} is ready, because ${why}`];
}

function aboutFees(feeMoney: number): string[] {
  if (feeMoney >= LEAST_FEE_MONEY) return [];
  return [`The bot's key has ${feeMoney / XLM} XLM left. One has to stay there, and the fees come out of the rest.`];
}
