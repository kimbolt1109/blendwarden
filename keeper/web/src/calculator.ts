import { PoolV2 } from "@blend-capital/blend-sdk";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { type Loan, readLoan } from "../../src/chain.ts";
import { type Holding, type Plan, SCALE, plan } from "../../src/plan.ts";
import { byId, el } from "./dom.ts";

const NETWORK = { rpc: "https://mainnet.sorobanrpc.com", passphrase: Networks.PUBLIC };
const POOL = "CBAKAZUEJBAFA2DCGBRS2WKJT3FNIMJBHTFL76AY7XMAVEINQNNIQWAO";
const XLM = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const EURC = "CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV";
const NAMES: Record<string, string> = { [XLM]: "XLM", [USDC]: "USDC", [EURC]: "EURC" };
const THRESHOLDS = { trigger: (SCALE * 11n) / 10n, target: (SCALE * 5n) / 4n };

export function startCalculator(): void {
  const form = byId("loan") as HTMLFormElement;
  const result = byId("result");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const address = String(new FormData(form).get("address")).trim();
    if (address && !StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) {
      result.replaceChildren("That is not a Stellar address. It should start with G or C and have 56 characters.");
      return;
    }
    result.replaceChildren("Reading the pool…");
    try {
      const loan = address ? await readLoan(NETWORK, POOL, address) : await exampleLoan();
      result.replaceChildren(...(loan.debt.length > 0 ? describe(loan) : ["This address owes nothing in the Fixed v2.1 pool."]));
    } catch (error) {
      result.replaceChildren(`Could not read the pool. ${error instanceof Error ? error.message : ""}`);
    }
  });
}

async function exampleLoan(): Promise<Loan> {
  const pool = await PoolV2.load(NETWORK, POOL);
  const oracle = await pool.loadOracle();
  const holding = (asset: string, tokens: bigint, side: "c_factor" | "l_factor"): Holding => {
    const { config } = pool.reserves.get(asset)!;
    const unit = 10n ** BigInt(config.decimals);
    return { asset, symbol: asset, decimals: config.decimals, amount: tokens * unit, price: oracle.getPrice(asset)!, factor: BigInt(config[side]) };
  };
  return {
    ledger: pool.metadata.latestLedger,
    poolStatus: pool.metadata.status,
    collateral: [holding(XLM, 10_000n, "c_factor")],
    debt: [holding(USDC, 700n, "l_factor")],
  };
}

function describe(loan: Loan): Node[] {
  const limit = liquidationDrop(loan);
  const slider = el("input", { type: "range", min: "0", max: "60", value: String(Math.min(60, Math.round(limit ?? 20))) });
  const outcome = el("p", { class: "outcome" });
  const update = () => outcome.replaceChildren(...forecast(loan, Number(slider.value)));
  slider.addEventListener("input", update);
  update();
  return [
    el("p", {}, `Lent: ${amounts(loan.collateral)}. Owed: ${amounts(loan.debt)}. Health now: ${number(after(loan, 0).healthBefore)}.`),
    el("p", { class: "answer" }, limit === null ? "A fall in XLM alone would not put this loan at risk." : limit <= 0 ? "This loan can be liquidated now." : `It can be liquidated once XLM falls ${limit.toFixed(1)}%.`),
    el("label", {}, "Suppose XLM suddenly falls ", slider),
    outcome,
  ];
}

function forecast(loan: Loan, drop: number): (Node | string)[] {
  const { healthBefore, healthAfter, requests, reason } = after(loan, drop);
  const start = `XLM down ${drop}%: health ${number(healthBefore)}. `;
  if (reason === "healthy") return [start, "The keeper waits. It acts below 1.10."];
  const holdings = [...loan.debt, ...loan.collateral];
  const actions = requests.map((r) => {
    const { decimals } = holdings.find((h) => h.asset === r.address)!;
    return `${r.request_type === 5 ? "repay" : "add"} ${tokens(r.amount, decimals)} ${name(r.address)}`;
  });
  return [start, el("strong", {}, `The keeper would ${actions.join(" and ")}`), `, which brings health to ${number(healthAfter)}. The account needs that much to spare.`];
}

/** What the keeper would decide if XLM lost `drop` percent and the account had enough to repay. */
function after(loan: Loan, drop: number): Plan {
  const cheaper = (h: Holding) => (h.asset === XLM ? { ...h, price: (h.price * BigInt(Math.round((100 - drop) * 1000))) / 100_000n } : h);
  const enough = { balance: 10n ** 30n, allowance: 10n ** 30n, cap: 10n ** 30n };
  return plan(
    {
      account: "",
      poolStatus: loan.poolStatus,
      auctionOpen: false,
      collateral: loan.collateral.map(cheaper),
      debt: loan.debt.map(cheaper),
      budgets: Object.fromEntries(loan.debt.map((h) => [h.asset, enough])),
    },
    THRESHOLDS,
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

const name = (asset: string) => NAMES[asset] ?? `${asset.slice(0, 4)}…`;
const tokens = (amount: bigint, decimals: number) => (Number(amount) / 10 ** decimals).toLocaleString("en", { maximumFractionDigits: 2 });
const amounts = (holdings: Holding[]) => holdings.map((h) => `${tokens(h.amount, h.decimals)} ${name(h.asset)}`).join(", ") || "nothing";
/** Rounded down, so 1.098 never reads as the 1.10 at which the keeper still waits. */
const number = (health: bigint | null) => (health === null ? "no debt" : (Number((health * 100n) / SCALE) / 100).toFixed(2));
