import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { Progress } from "../demo/progress.ts";

const folder = mkdtempSync(join(tmpdir(), "blendwarden-"));
const file = join(folder, "progress.jsonl");
afterEach(() => rmSync(file, { force: true }));
after(() => rmSync(folder, { recursive: true }));
const never = async () => assert.fail("this step was finished before");

test("a finished step does not run again, and gives back the same result", async () => {
  const results = { text: "a", nothing: undefined, health: 12_500_000n, plan: { requests: [{ amount: 1n }], after: null } };
  for (const [name, result] of Object.entries(results)) await new Progress(file).step(name, async () => result);
  const later = new Progress(file);
  assert.ok(later.isResumed);
  for (const [name, result] of Object.entries(results)) assert.deepEqual(await later.step(name, never), result);
});

test("a step that failed runs again and still knows its transaction", async () => {
  const first = new Progress(file);
  await assert.rejects(first.step("pay", async (outbox) => {
    outbox.envelope = "signed";
    throw new Error("cut off");
  }));
  const seen = await new Progress(file).step("pay", async (outbox) => outbox.envelope);
  assert.equal(seen, "signed");
});

test("a cut-off line spoils nothing but itself, wherever the cut is", async () => {
  const progress = new Progress(file);
  await progress.step("one", async () => 1);
  const before = readFileSync(file, "utf8");
  await progress.step("two", async () => ({ amount: 2n }));
  const whole = readFileSync(file, "utf8");
  for (let length = before.length; length <= whole.length; length++) {
    writeFileSync(file, whole.slice(0, length));
    const resumed = new Progress(file);
    assert.equal(await resumed.step("one", never), 1);
    assert.deepEqual(await resumed.step("two", async () => ({ amount: 2n })), { amount: 2n });
    await resumed.step("three", async () => 3);
    const later = new Progress(file);
    assert.deepEqual(await later.step("two", never), { amount: 2n });
    assert.equal(await later.step("three", never), 3);
  }
});

test("two steps with one name are a mistake in the script", async () => {
  const progress = new Progress(file);
  await progress.step("one", async () => 1);
  await assert.rejects(progress.step("one", async () => 2), /two steps called "one"/);
});

test("the file says what it holds, and the script can delete it", () => {
  const progress = new Progress(file);
  assert.equal(progress.isResumed, false);
  assert.match(readFileSync(file, "utf8").split("\n")[0]!, /secret keys of throwaway testnet accounts.*do not share it/);
  progress.delete();
  assert.equal(new Progress(file).isResumed, false);
});
