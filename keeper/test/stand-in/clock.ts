/** Time for the tests: a pause takes no real time, it moves the clock that both sides share. */

import { mock } from "node:test";
import { Networks } from "@stellar/stellar-sdk";
import { Network } from "../../src/network.ts";
import type { StandIn } from "./server.ts";

mock.timers.enable({ apis: ["Date"], now: Date.now() });

export const passTime = (seconds: number): void => mock.timers.tick(seconds * 1_000);

/** A connection of a client that has just started. */
export const connect = (standIn: StandIn): Network => new Network(standIn.url, Networks.TESTNET, async () => passTime(2));
