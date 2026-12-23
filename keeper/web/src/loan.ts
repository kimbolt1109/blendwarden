import { Keypair } from "@stellar/stellar-sdk";
import { type Attempt, attempts } from "../../demo/attempts.ts";
import { acceptUsdc, openLoan } from "../../demo/loan.ts";
import type { Loan, Report } from "../../demo/report.ts";
import { Testnet } from "../../demo/testnet.ts";
import { byId, el } from "./dom.ts";

const net = new Testnet();

/** Opens a loan with keys made in this tab, then shows what the bot's key can do with it. */
export function startChallenge(report: Report): void {
  const button = byId("open") as HTMLButtonElement;
  const progress = byId("progress");
  button.disabled = false;
  button.addEventListener("click", async () => {
    button.disabled = true;
    progress.replaceChildren();
    const owner = Keypair.random();
    const bot = Keypair.random();
    const done = (what: string, hash?: string) =>
      progress.append(el("li", {}, hash ? el("a", { href: explorer(hash) }, what) : what));
    try {
      await Promise.all([owner, bot].map((key) => net.server.fundAddress(key.publicKey())));
      done("Two new keys, funded with test money");
      await acceptUsdc(net, bot, report.usdcIssuer);
      const accountCode = Uint8Array.from(report.wasmSha256.warden_account!.match(/../g)!, (hex) => parseInt(hex, 16));
      const loan = await openLoan(net, { owner, keeper: bot, contracts: report.contracts, accountCode }, done);
      byId("key").textContent = bot.secret();
      byId("tag").hidden = false;
      button.hidden = true;
      showAttempts(report, loan, bot);
    } catch (error) {
      progress.append(el("li", { class: "bad" }, el("strong", {}, "Stopped. "), error instanceof Error ? error.message : String(error)));
      button.textContent = "Try again";
      button.disabled = false;
    }
  });
}

function showAttempts(report: Report, loan: Loan, bot: Keypair): void {
  const body = el("tbody");
  for (const attempt of attempts(report.contracts, bot.publicKey(), loan.account)) {
    const button = el("button", { type: "button" }, "Try it");
    const plain = el("td", { "data-label": "Plain rule" });
    const guarded = el("td", { "data-label": "BlendWarden rule" });
    button.addEventListener("click", async () => {
      button.disabled = true;
      await Promise.all([run(attempt, loan.account, loan.plainRule, bot, plain), run(attempt, loan.account, loan.guardedRule, bot, guarded)]);
      button.textContent = "Try again";
      button.disabled = false;
    });
    body.append(el("tr", {}, el("th", { scope: "row" }, el("span", {}, attempt.what), button), plain, guarded));
  }
  const heading = (name: string) => el("th", { scope: "col" }, name);
  const head = el("thead", {}, el("tr", {}, heading("What you try with the bot’s key"), heading("Plain rule"), heading("BlendWarden rule")));
  byId("attempts").replaceChildren(el("table", {}, head, body));
}

async function run(attempt: Attempt, account: string, ruleId: number, bot: Keypair, cell: HTMLElement): Promise<void> {
  cell.className = "";
  cell.replaceChildren("Asking the network…");
  try {
    const outcome = await net.trySimulate(account, ruleId, bot, attempt);
    const passes = outcome.status === "passes";
    cell.className = passes === attempt.helpsOwner ? "good" : "bad";
    cell.replaceChildren(el("strong", {}, passes ? "Goes through." : "Refused."), " ", passes ? attempt.ifItWorks : outcome.error);
  } catch (error) {
    cell.replaceChildren(`No answer from the test network. ${error instanceof Error ? error.message : ""}`);
  }
}

export function showSteps({ steps }: Report): void {
  for (const { what, hash, error } of steps) {
    const result = hash ? el("a", { href: explorer(hash) }, "See the transaction") : el("em", {}, `Refused. ${error}`);
    byId("steps").append(el("li", {}, el("span", {}, what), result));
  }
}

const explorer = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;
