/** Counts events recorded on Stellar's main network between 16 and 20 December 2026. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { rpc } from "@stellar/stellar-sdk";
import { countLiquidations, countLoans } from "./activity.ts";
import type { Network } from "../src/network.ts";
import { readEvent, readWeek } from "./events.ts";

const SAMPLE = new URL("sample-events.json", import.meta.url);
const raw = JSON.parse(readFileSync(SAMPLE, "utf8")) as rpc.Api.RawEventResponse[];
const parsed = rpc.parseRawEvents({
  events: raw,
  cursor: "",
  latestLedger: 0,
  oldestLedger: 0,
  latestLedgerCloseTime: "0",
  oldestLedgerCloseTime: "0",
}).events;
const recorded = parsed.map(readEvent);

const USER = "GD3ZOZM4";
const PAYER = "GDFCGCHY";
const VAULT = "CB2GDECX";
const FLASH_BOTS = ["CDSQUXKE", "GAWPNBS5"];
const LIQUIDATOR = "CD5D72H4";

const short = (accounts: Iterable<string>): string[] => [...accounts].map((id) => id.slice(0, 8)).sort();

test("counts each account once per action, and once in total", () => {
  const { borrowed, repaid, addedCollateral, all } = countLoans([...recorded, ...recorded]);
  assert.deepEqual(short(borrowed), [USER, VAULT].sort());
  assert.deepEqual(short(addedCollateral), [USER]);
  assert.deepEqual(short(repaid), [PAYER, ...FLASH_BOTS, LIQUIDATOR].sort());
  assert.deepEqual(short(all), [USER, VAULT, PAYER, ...FLASH_BOTS, LIQUIDATOR].sort());
});

test("sets apart accounts that only repaid a flash loan or a liquidation they had just bought", () => {
  assert.deepEqual(short(countLoans(recorded).passingThrough), [...FLASH_BOTS, LIQUIDATOR].sort());
});

test("a bot that also has a loan of its own counts as a borrower", () => {
  const flashRepay = recorded.find(({ name, about }) => name === "repay" && String(about[1]).startsWith("GAWPNBS5"))!;
  const ownRepay = { ...flashRepay, tx: "another transaction" };
  assert.deepEqual(short(countLoans([...recorded, ownRepay]).passingThrough), ["CDSQUXKE", LIQUIDATOR].sort());
});

test("counts liquidations by what happened to them, without the auctions of interest", () => {
  const { opened, cancelled, filled } = countLiquidations(recorded);
  assert.equal(opened.length, 1);
  assert.equal(cancelled.length, 1);
  assert.equal(filled.length, 1);
  assert.equal(opened[0]!.time, "2026-12-20T14:55:47Z");
  assert.ok(opened[0]!.account.startsWith("GCYSGRXU"));
});

test("reads what the buyer of a liquidation got and took over", () => {
  const [{ collateral, debt }] = countLiquidations(recorded).filled as [ReturnType<typeof countLiquidations>["filled"][0]];
  assert.deepEqual(Object.entries(collateral), [["CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75", 50_992_302n]]);
  assert.deepEqual(Object.entries(debt), [["CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV", 47_964_999n]]);
});

/** A server that has the recorded events, two on a page, and keeps getting newer ledgers. */
function serverWithPages(pages: number): { network: Network; asked: rpc.Api.GetEventsRequest[] } {
  const asked: rpc.Api.GetEventsRequest[] = [];
  const server = {
    getHealth: async () => ({ oldestLedger: 100, latestLedger: 100 + pages }),
    getEvents: async (request: rpc.Api.GetEventsRequest) => {
      const page = asked.push(request);
      return {
        events: parsed.slice(2 * page - 2, 2 * page).map((event) => ({ ...event, ledger: 100 + page })),
        cursor: `${BigInt(100 + page) << 32n}-0`,
        oldestLedger: 100,
        oldestLedgerCloseTime: "1797521412",
        latestLedger: 99 + pages + page,
        latestLedgerCloseTime: "1798126307",
      };
    },
  };
  return { network: { server, ask: (question: () => unknown) => question() } as unknown as Network, asked };
}

test("reads page after page until the ledger that was the newest at the start", async () => {
  const { network, asked } = serverWithPages(3);
  const { first, last, events } = await readWeek(network, ["borrow"]);
  assert.deepEqual(first, { ledger: 100, time: "2026-12-17T15:30:12Z" });
  assert.deepEqual(last, { ledger: 103, time: "2026-12-24T15:31:47Z" });
  assert.deepEqual(events.map(({ tx }) => tx), raw.slice(0, 6).map(({ txHash }) => txHash));
  assert.deepEqual(asked.map(({ startLedger, cursor }) => startLedger ?? cursor), [100, `${101n << 32n}-0`, `${102n << 32n}-0`]);
});

test("asks for at most five names in a filter, which is what a server accepts", async () => {
  const { network, asked } = serverWithPages(1);
  await readWeek(network, ["a", "b", "c", "d", "e", "f", "g"], "a pool");
  assert.deepEqual(asked[0]!.filters.map(({ topics }) => topics!.length), [5, 2]);
  assert.deepEqual(asked[0]!.filters.map(({ contractIds }) => contractIds), [["a pool"], ["a pool"]]);
});
