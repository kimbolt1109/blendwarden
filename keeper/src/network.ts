/** A connection to a Stellar RPC server that asks again until it gets an answer it can use. */

import { Keypair, rpc, xdr } from "@stellar/stellar-sdk";
import { messageOf } from "./errors.ts";

const TRIES = 15;
const PAUSE_MS = 2_000;
const ANSWER_WITHIN_MS = 20_000;
/** A new ledger comes every five or six seconds. */
const OLDEST_NEWS_SECONDS = 120;

export class Network {
  readonly url: string;
  readonly passphrase: string;
  readonly server: rpc.Server;
  /** The same connection in the words of Blend's SDK, which opens its own. */
  readonly blend: { rpc: string; passphrase: string; opts: rpc.Server.Options };
  /** Waits a moment before the next question. */
  readonly pause: () => Promise<void>;
  private oldest = 0;

  constructor(url: string, passphrase: string, pause = (): Promise<void> => new Promise((done) => setTimeout(done, PAUSE_MS))) {
    const isLocal = ["localhost", "127.0.0.1"].includes(new URL(url).hostname);
    const opts = { allowHttp: isLocal, timeout: ANSWER_WITHIN_MS };
    this.url = url;
    this.passphrase = passphrase;
    this.server = new rpc.Server(url, opts);
    this.blend = { rpc: url, passphrase, opts };
    this.pause = pause;
  }

  /** From now on, a node that is behind this ledger is asked again. It would tell us old news. */
  notBefore(ledger: number): void {
    this.oldest = Math.max(this.oldest, ledger);
  }

  async ask<T extends { latestLedger: number }>(question: () => Promise<T>): Promise<T> {
    let why = "";
    for (let left = TRIES; left > 0; left--) {
      if (why) await this.pause();
      try {
        const answer = await question();
        if (!this.isBehind(answer)) return answer;
        why = `it is at ledger ${answer.latestLedger}, and we need ${this.oldest}`;
      } catch (error) {
        why = messageOf(error);
      }
    }
    throw new Error(`No usable answer from ${new URL(this.url).host}: ${why}`);
  }

  /**
   * Throws when the node gets no new ledgers: it still answers, but with old prices. Throws
   * too when this computer's clock is slow, because then every call is too old when it arrives.
   * The question about a transaction that does not exist has the shortest answer with a time in it.
   */
  async awake(): Promise<void> {
    const { latestLedger, latestLedgerCloseTime } = await this.ask(() => this.server.getTransaction("0".repeat(64)));
    const age = Date.now() / 1000 - Number(latestLedgerCloseTime);
    if (age > OLDEST_NEWS_SECONDS) {
      throw new Error(`${new URL(this.url).host} gets no new ledgers. Its newest one is ${Math.round(age / 60)} minutes old, or this computer's clock is wrong.`);
    }
    if (age < -OLDEST_NEWS_SECONDS) throw new Error(`This computer's clock is ${Math.round(-age / 60)} minutes slow. Set it right first.`);
    this.notBefore(latestLedger);
  }

  async ledger(): Promise<number> {
    return (await this.ask(() => this.server.getHealth())).latestLedger;
  }

  async entry(key: xdr.LedgerKey): Promise<xdr.LedgerEntryData | undefined> {
    const { entries } = await this.ask(() => this.server.getLedgerEntries(key));
    return entries[0]?.val;
  }

  /** The server that gave this answer has not seen the newest ledger that we know of. */
  isBehind(answer: { latestLedger: number }): boolean {
    return answer.latestLedger < this.oldest;
  }

  /** The number of the account's last transaction, or undefined when there is no such account. */
  async sequence(id: string): Promise<string | undefined> {
    return (await this.account(id))?.sequence;
  }

  /** An ordinary account. The SDK's getAccount says "not found" about every network fault too. */
  async account(id: string): Promise<{ sequence: string; balance: bigint } | undefined> {
    const accountId = Keypair.fromPublicKey(id).xdrAccountId();
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId }));
    const { entries, latestLedger } = await this.ask(() => this.server.getLedgerEntries(key));
    // Whatever is read next has to include the transactions counted here.
    this.notBefore(latestLedger);
    const found = entries[0]?.val;
    return found?.type === "account" ? { sequence: found.account.seqNum.toString(), balance: found.account.balance } : undefined;
  }
}
