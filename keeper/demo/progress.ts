/**
 * Lets a long script continue where it stopped. Each finished step, and each signed
 * transaction before it leaves, becomes one line in a file.
 */

import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Outbox } from "../src/send.ts";

const NOTE =
  "Progress of an unfinished script. This file can hold the secret keys of throwaway testnet accounts. " +
  "It is in .gitignore: do not share it. The script deletes it at the end. Delete it yourself to start over.";

interface Line {
  step: string;
  /** A signed transaction that may be on its way. */
  sending?: string;
  /** What the finished step gave back. */
  result?: unknown;
}

export class Progress {
  readonly isResumed: boolean;
  private readonly file: string;
  private readonly finished = new Map<string, unknown>();
  private readonly sending = new Map<string, string>();
  private readonly begun = new Set<string>();

  constructor(file: string) {
    this.file = file;
    this.isResumed = existsSync(file);
    if (this.isResumed) this.read();
    else writeFileSync(file, JSON.stringify({ note: NOTE }), { mode: 0o600 });
  }

  /**
   * Runs a step once and remembers what it gave back. A step may send one transaction
   * and has to use this outbox for it. Then a step that was cut off finds its own
   * transaction again instead of sending another one.
   */
  async step<T>(name: string, work: (outbox: Outbox) => Promise<T>): Promise<T> {
    if (this.begun.has(name)) throw new Error(`There are two steps called "${name}".`);
    this.begun.add(name);
    if (!this.finished.has(name)) {
      const result = await work(this.outboxOf(name));
      // The caller gets the written form, so that a first run and a resumed one see the same.
      this.finished.set(name, this.write({ step: name, result }).result);
    }
    return this.finished.get(name) as T;
  }

  delete(): void {
    rmSync(this.file);
  }

  /** Emptying the outbox is not written down. Until the step is finished, looking the transaction up again gives the same answer. */
  private outboxOf(name: string): Outbox {
    let envelope = this.sending.get(name);
    const write = (sending: string) => this.write({ step: name, sending });
    return {
      get envelope() {
        return envelope;
      },
      set envelope(next) {
        if (next !== undefined) write(next);
        envelope = next;
      },
    };
  }

  /** Starts with the line break, so that a line that was cut off spoils only itself. */
  private write(line: Line): Line {
    const text = JSON.stringify(line, (_, value: unknown) => (typeof value === "bigint" ? { bigint: value.toString() } : value));
    appendFileSync(this.file, `\n${text}`);
    return parse(text)!;
  }

  private read(): void {
    for (const text of readFileSync(this.file, "utf8").split("\n").slice(1)) {
      const line = parse(text);
      if (line?.sending) this.sending.set(line.step, line.sending);
      else if (line) this.finished.set(line.step, line.result);
    }
  }
}

function parse(text: string): Line | undefined {
  try {
    return JSON.parse(text, (_, value) => (typeof value?.bigint === "string" ? BigInt(value.bigint) : value)) as Line;
  } catch {
    return undefined;
  }
}
