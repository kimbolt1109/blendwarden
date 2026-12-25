/** Puts amounts and the bot's requests into words, for the demo's record and for the page. */

import { type Holding, REQUEST, type Request } from "../src/plan.ts";

/** What to call a token, by its address. */
export type Tokens = Record<string, Pick<Holding, "symbol" | "decimals">>;

export function amountText(units: bigint, decimals: number): string {
  const amount = Number(units) / 10 ** decimals;
  return amount.toLocaleString("en", { maximumFractionDigits: amount < 0.01 ? decimals : 2 });
}

const DEEDS: Record<number, { did: string; would: string; job: string }> = {
  [REQUEST.repay]: { did: "repaid", would: "repay", job: "" },
  [REQUEST.supplyCollateral]: { did: "added", would: "add", job: " as collateral" },
};
const CANCELLED = { did: "cancelled the liquidation", would: "cancel the liquidation" };

/** What the requests do for the loan. The one that only makes Blend check the loan is left out. */
export function deeds(requests: Request[], tokens: Tokens, tense: "did" | "would"): string {
  return requests
    .flatMap(({ request_type, address, amount }) => {
      if (request_type === REQUEST.cancelAuction) return [CANCELLED[tense]];
      const deed = DEEDS[request_type];
      return deed ? [`${deed[tense]} ${tokenText(amount, address, tokens)}${deed.job}`] : [];
    })
    .join(" and ");
}

export function tokenText(units: bigint, asset: string, tokens: Tokens): string {
  const { symbol, decimals } = tokens[asset]!;
  return `${amountText(units, decimals)} ${symbol}`;
}
