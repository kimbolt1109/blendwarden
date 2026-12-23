import { Networks, rpc } from "@stellar/stellar-sdk";
import { type Attempt, attempts } from "../../demo/attempts.ts";
import { demoKeeper } from "../../demo/keeper-key.ts";
import type { Loan, Report } from "../../demo/report.ts";
import { signedCall, simulate } from "../../src/send.ts";
import { byId, el } from "./dom.ts";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const keeper = demoKeeper();

export function showAttempts(report: Report): void {
  const { unguarded, guarded } = report.loans;
  const pairs = attempts(report, unguarded.account).map(
    (attempt, i) => [attempt, attempts(report, guarded.account)[i]!] as const,
  );
  const body = el("tbody");
  for (const [without, withGuard] of pairs) {
    const button = el("button", { type: "button" }, "Try it");
    const left = el("td", { "data-label": "Without BlendWarden" });
    const right = el("td", { "data-label": "With BlendWarden" });
    button.addEventListener("click", async () => {
      button.disabled = true;
      await Promise.all([run(without, unguarded, left), run(withGuard, guarded, right)]);
      button.textContent = "Try again";
      button.disabled = false;
    });
    body.append(el("tr", {}, el("th", { scope: "row" }, el("span", {}, without.what), button), left, right));
  }
  byId("attempts").append(
    el(
      "table",
      {},
      el(
        "thead",
        {},
        el("tr", {}, el("th", { scope: "col" }, "What you try"), el("th", { scope: "col" }, "Without BlendWarden"), el("th", { scope: "col" }, "With BlendWarden")),
      ),
      body,
    ),
  );
}

async function run(attempt: Attempt, loan: Loan, cell: HTMLElement): Promise<void> {
  cell.className = "";
  cell.replaceChildren("Asking the network…");
  const isRescue = attempt.id === "repay";
  try {
    const { contract, functionName, args } = attempt;
    const call = { ...loan, contract, functionName, args };
    const operation = await signedCall(server, call, keeper, Networks.TESTNET);
    const outcome = await simulate(server, keeper.publicKey(), operation, Networks.TESTNET);
    const passes = outcome.status === "passes";
    cell.className = passes === isRescue ? "good" : "bad";
    cell.replaceChildren(el("strong", {}, passes ? "Goes through." : "Refused."), " ", passes ? attempt.ifItWorks : outcome.error);
  } catch (error) {
    cell.replaceChildren(`No answer from the test network. ${error instanceof Error ? error.message : ""}`);
  }
}

export function showSteps({ steps }: Report): void {
  for (const { what, hash, error } of steps) {
    const link = hash && el("a", { href: `https://stellar.expert/explorer/testnet/tx/${hash}` }, "See the transaction");
    byId("steps").append(el("li", {}, el("span", {}, what), link || el("em", {}, `Refused. ${error}`)));
  }
}
