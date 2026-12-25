/** Counts who used a Blend pool, and which loans were liquidated. */

import type { ContractEvent } from "./events.ts";

const LIQUIDATION = 0;

export const LOAN_EVENTS = ["borrow", "repay", "supply_collateral", "flash_loan", "new_auction", "delete_auction", "fill_auction"];

export interface Loans {
  borrowed: Set<string>;
  repaid: Set<string>;
  addedCollateral: Set<string>;
  /** Every account that did at least one of the three. */
  all: Set<string>;
  /** Those that only repaid what they took over in the same transaction: a flash loan, or a liquidation they bought. */
  passingThrough: Set<string>;
}

export interface Liquidation {
  time: string;
  tx: string;
  account: string;
  /** Token -> amount, in the pool's own units. */
  collateral: Record<string, bigint>;
  debt: Record<string, bigint>;
}

export function countLoans(events: ContractEvent[]): Loans {
  const who = (name: string): Set<string> => new Set(events.filter((event) => event.name === name).map(accountOf));
  const [borrowed, repaid, addedCollateral] = [who("borrow"), who("repay"), who("supply_collateral")];
  const all = new Set([...borrowed, ...repaid, ...addedCollateral]);
  const sameTransaction = new Set(events.flatMap(debtTakenOver));
  const ownRepays = events.filter((event) => event.name === "repay" && !sameTransaction.has(`${event.tx} ${accountOf(event)}`));
  const lasting = new Set([...borrowed, ...addedCollateral, ...ownRepays.map(accountOf)]);
  return { borrowed, repaid, addedCollateral, all, passingThrough: new Set([...all].filter((id) => !lasting.has(id))) };
}

export function countLiquidations(events: ContractEvent[]): Record<"opened" | "cancelled" | "filled", Liquidation[]> {
  const liquidations = events.filter(isLiquidation);
  const named = (name: string): Liquidation[] => liquidations.filter((event) => event.name === name).map(readLiquidation);
  return { opened: named("new_auction"), cancelled: named("delete_auction"), filled: named("fill_auction") };
}

function debtTakenOver(event: ContractEvent): string[] {
  if (event.name === "flash_loan") return [`${event.tx} ${accountOf(event)}`];
  if (event.name !== "fill_auction" || !isLiquidation(event)) return [];
  const [buyer] = event.value as [string];
  return [`${event.tx} ${buyer}`];
}

function isLiquidation({ name, about }: ContractEvent): boolean {
  return name.endsWith("_auction") && about[0] === LIQUIDATION;
}

function readLiquidation(event: ContractEvent): Liquidation {
  // The terms come last. A cancelled auction has none.
  const terms = Array.isArray(event.value) ? (event.value.at(-1) as { lot: Record<string, bigint>; bid: Record<string, bigint> }) : undefined;
  return { time: event.time, tx: event.tx, account: accountOf(event), collateral: terms?.lot ?? {}, debt: terms?.bid ?? {} };
}

/** The loan's owner. It follows the token, or the kind of auction. */
const accountOf = ({ about }: ContractEvent): string => String(about[1]);
