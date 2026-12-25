/** Reads every contract event of some names that a public server still keeps. That is about one week. */

import { type rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { Network } from "../src/network.ts";

const PAGE = 10_000;
const TOPICS_IN_A_FILTER = 5;

export interface ContractEvent {
  name: string;
  /** What follows the name, for example the token and the account. */
  about: unknown[];
  value: unknown;
  contract: string;
  tx: string;
  ledger: number;
  time: string;
}

export interface Window {
  first: { ledger: number; time: string };
  last: { ledger: number; time: string };
}

export function readEvent(event: rpc.Api.EventResponse): ContractEvent {
  const [name, ...about] = event.topic.map((topic): unknown => scValToNative(topic));
  return {
    name: String(name),
    about,
    value: scValToNative(event.value),
    contract: event.contractId?.contractId() ?? "",
    tx: event.txHash,
    ledger: event.ledger,
    time: event.ledgerClosedAt,
  };
}

export async function readWeek(network: Network, names: string[], contract?: string): Promise<Window & { events: ContractEvent[] }> {
  const filters = filtersFor(names, contract);
  // The oldest ledger drops out every 5 seconds, so both questions are asked again together.
  let page = await network.ask(async () => {
    const { oldestLedger } = await network.server.getHealth();
    return network.server.getEvents({ startLedger: oldestLedger, filters, limit: PAGE });
  });
  const first = { ledger: page.oldestLedger, time: timeOf(page.oldestLedgerCloseTime) };
  const last = { ledger: page.latestLedger, time: timeOf(page.latestLedgerCloseTime) };
  const events = page.events.map(readEvent);
  while (ledgerOf(page.cursor) < last.ledger) {
    const { cursor } = page;
    const done = (ledgerOf(cursor) - first.ledger) / (last.ledger - first.ledger);
    console.error(`  ${Math.round(done * 100)} percent of the week read, ${events.length} events so far`);
    page = await network.ask(() => network.server.getEvents({ cursor, filters, limit: PAGE }));
    events.push(...page.events.map(readEvent));
  }
  return { first, last, events: events.filter(({ ledger }) => ledger <= last.ledger) };
}

function filtersFor(names: string[], contract?: string): rpc.Api.EventFilter[] {
  const topics = names.map((name) => [xdr.ScVal.scvSymbol(name).toXDR("base64"), "**"]);
  const groups = Array.from({ length: Math.ceil(topics.length / TOPICS_IN_A_FILTER) }, (_, i) =>
    topics.slice(i * TOPICS_IN_A_FILTER, (i + 1) * TOPICS_IN_A_FILTER),
  );
  return groups.map((group) => ({ type: "contract", topics: group, ...(contract && { contractIds: [contract] }) }));
}

/** A cursor starts with the ledger's number, shifted left by 32 bits. */
const ledgerOf = (cursor: string): number => Number(BigInt(cursor.split("-")[0]!) >> 32n);

const timeOf = (seconds: string): string => new Date(Number(seconds) * 1000).toISOString().replace(".000", "");
