import assert from "node:assert/strict";
import { test } from "node:test";
import { type Readiness, isRuleOver, warnings } from "../src/ready.ts";

const ONE = 10_000_000n;
const DAY = 17_280;
const ready: Readiness = {
  ledger: 1_000_000,
  ruleEnds: 1_000_000 + 30 * DAY,
  feeMoney: 100n * ONE,
  budgets: { TOKEN: { balance: 400n * ONE, allowance: 300n * ONE, repayCap: 200n * ONE, collateralCap: 100n * ONE } },
};
const after = (change: Partial<Readiness>) => warnings({ ...ready, ...change });
const withBudget = (change: object) => after({ budgets: { TOKEN: { ...ready.budgets.TOKEN!, ...change } } });

test("a bot that has all it needs gives no warning", () => {
  assert.deepEqual(warnings(ready), []);
  assert.deepEqual(after({ ruleEnds: null }), []);
});

test("warns a week before the rule ends, and says so when it has ended", () => {
  assert.deepEqual(after({ ruleEnds: ready.ledger + 8 * DAY }), []);
  assert.match(after({ ruleEnds: ready.ledger + 3 * DAY }).join(), /^The bot's rule ends in about 3 days\..+install-guard/);
  assert.match(after({ ruleEnds: ready.ledger + 100 }).join(), /ends in less than a day/);
  assert.match(after({ ruleEnds: ready.ledger - 1 }).join(), /^The bot's rule has ended, so it can do nothing\./);
  assert.deepEqual([ready.ledger - 1, ready.ledger, null].map((ruleEnds) => isRuleOver({ ...ready, ruleEnds })), [true, false, false]);
});

test("warns when less than one full call is left, and says what is short", () => {
  assert.deepEqual(withBudget({ allowance: 0n }), ["Only 0% of the bot's limit for TOKEN is ready, because the pool may take no more than that. The allowance was used or has ended."]);
  assert.deepEqual(withBudget({ balance: 299n * ONE }), ["Only 99% of the bot's limit for TOKEN is ready, because the account holds no more than that."]);
  assert.deepEqual(withBudget({ balance: 0n, repayCap: 0n, collateralCap: 0n }), []);
});

test("warns when the bot can hardly pay its fees", () => {
  assert.match(after({ feeMoney: 2n * ONE }).join(), /^The bot's key has 2 XLM left/);
  assert.equal(after({ feeMoney: 9n * ONE }).length, 1, "too little to bring archived contracts back");
  assert.deepEqual(after({ feeMoney: 10n * ONE }), []);
});
