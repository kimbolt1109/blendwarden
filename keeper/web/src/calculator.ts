/** Reads a loan from the main network and shows how far XLM can fall. Sends nothing. */

import { Networks, StrKey } from "@stellar/stellar-sdk";
import type { Tokens } from "../../demo/deeds.ts";
import { type Loan, readLoan, readPool, readTerms, short } from "../../src/chain.ts";
import { messageOf } from "../../src/errors.ts";
import { Network } from "../../src/network.ts";
import { type Holding, type Plan, SCALE, plan } from "../../src/plan.ts";
import { USUAL_THRESHOLDS } from "../../src/settings.ts";
import { byId, el, onClick, spoken } from "./dom.ts";
import { fallAnswer, forecast, loanSummary } from "./words.ts";

const POOL = "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO";
const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const EURC = "CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV";
const NAMES: Record<string, string> = { [XLM]: "XLM", [USDC]: "USDC", [EURC]: "EURC" };

export function startCalculator(): void {
  const network = new Network("https://mainnet.sorobanrpc.com", Networks.PUBLIC);
  const form = byId<HTMLFormElement>("loan");
  const result = byId("result");
  form.addEventListener("submit", (event) => event.preventDefault());
  onClick(form.querySelector("button")!, async () => {
    const address = String(new FormData(form).get("address")).trim();
    if (address && !StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) {
      result.replaceChildren("That is not a Stellar address. It should start with G or C and have 56 characters.");
      return;
    }
    result.replaceChildren("Reading the pool…");
    try {
      const loan = address ? await readLoan(network, POOL, address) : await exampleLoan(network);
      result.replaceChildren(...(loan.debt.length > 0 ? describe(loan) : ["This address owes nothing in the Fixed v2.1 pool."]));
    } catch (error) {
      result.replaceChildren(`Could not read the pool. ${messageOf(error)}`);
    }
  });
}

async function exampleLoan(network: Network): Promise<Loan> {
  const pool = await readPool(network, POOL);
  const [xlm, usdc] = await Promise.all([readTerms(network, pool, XLM), readTerms(network, pool, USDC)]);
  const amount = (tokens: bigint, decimals: number) => tokens * 10n ** BigInt(decimals);
  return {
    ledger: pool.metadata.latestLedger,
    poolStatus: pool.metadata.status,
    minCollateral: pool.metadata.minCollateral,
    collateral: [{ ...xlm.collateral, amount: amount(10_000n, xlm.collateral.decimals) }],
    debt: [{ ...usdc.debt, amount: amount(700n, usdc.debt.decimals) }],
  };
}

function describe(loan: Loan): Node[] {
  const tokens: Tokens = Object.fromEntries(
    [...loan.collateral, ...loan.debt].map(({ asset, decimals }) => [asset, { symbol: NAMES[asset] ?? short(asset), decimals }]),
  );
  const limit = liquidationDrop(loan);
  const slider = el("input", { type: "range", min: "0", max: "60", value: String(Math.min(60, Math.round(limit ?? 20))) });
  const outcome = el("p", { class: "outcome" });
  const update = () => {
    const drop = Number(slider.value);
    const { start, ...said } = forecast(after(loan, drop), drop, USUAL_THRESHOLDS.trigger, tokens);
    slider.ariaValueText = `${drop} percent`;
    outcome.replaceChildren(start, " ", ...spoken(said));
  };
  slider.addEventListener("input", update);
  update();
  return [
    el("p", {}, loanSummary(loan, after(loan, 0).healthBefore ?? 0n, tokens)),
    el("p", { class: "answer" }, fallAnswer(limit)),
    el("label", {}, "Suppose XLM suddenly falls ", slider),
    outcome,
  ];
}

/** What the bot would decide if XLM lost `drop` percent and the account had enough to repay. */
function after(loan: Loan, drop: number): Plan {
  const cheaper = <T extends Holding>(h: T): T => (h.asset === XLM ? { ...h, price: (h.price * BigInt(Math.round((100 - drop) * 1000))) / 100_000n } : h);
  const plenty = 10n ** 30n;
  const enough = { balance: plenty, allowance: plenty, repayCap: plenty, collateralCap: 0n };
  return plan(
    {
      ...loan,
      account: "",
      auctionOpen: false,
      collateral: loan.collateral.map(cheaper),
      debt: loan.debt.map(cheaper),
      budgets: Object.fromEntries(loan.debt.map((h) => [h.asset, enough])),
      maxRequests: 8,
    },
    USUAL_THRESHOLDS,
  );
}

/** The fall in XLM, in percent, at which health reaches 1. Null if it never does. */
function liquidationDrop(loan: Loan): number | null {
  const unsafe = (drop: number) => (after(loan, drop).healthBefore ?? SCALE * 2n) < SCALE;
  if (unsafe(0)) return 0;
  if (!unsafe(99.9)) return null;
  let [low, high] = [0, 99.9];
  while (high - low > 0.05) {
    const middle = (low + high) / 2;
    if (unsafe(middle)) high = middle;
    else low = middle;
  }
  return high;
}
