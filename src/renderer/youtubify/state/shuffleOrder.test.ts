// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { shuffleKeepingCurrent, shuffleUpcoming } from "./shuffleOrder.ts";

const ids = Array.from({ length: 50 }, (_, i) => `v${i}`);

test("keeps the current song first and every song exactly once", () => {
  const out = shuffleKeepingCurrent(ids, "v17");
  assert.equal(out[0], "v17");
  assert.deepEqual([...out].sort(), [...ids].sort());
});

test("current song not in the list: plain shuffle of all songs", () => {
  const out = shuffleKeepingCurrent(ids, "missing");
  assert.deepEqual([...out].sort(), [...ids].sort());
});

test("player bar: played songs stay out, duplicates collapse, current first", () => {
  // history a,b | current c | upcoming d,a(played),e,d(dup),c(dup of current)
  const out = shuffleUpcoming(["a", "b", "c", "d", "a", "e", "d", "c"], 2, "c");
  assert.equal(out[0], "c");
  assert.deepEqual([...out].sort(), ["c", "d", "e"]);
});

test("player bar: shuffling twice never grows the list", () => {
  const first = shuffleUpcoming(ids, 10, "v10");
  const queue = [...ids.slice(0, 10), ...first]; // history kept, shuffled upcoming after it
  const second = shuffleUpcoming(queue, 10, "v10");
  assert.equal(second.length, first.length);
  assert.equal(second.length, 40);
});

test("does not change the input", () => {
  const copy = [...ids];
  shuffleKeepingCurrent(ids, "v3");
  assert.deepEqual(ids, copy);
});
