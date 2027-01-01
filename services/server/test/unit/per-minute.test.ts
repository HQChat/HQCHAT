// The in-memory counter behind the broker's authorisation hook: how many
// database lookups one client may cause in a minute.

import assert from "node:assert/strict";
import { test } from "node:test";
import { PerMinute } from "../../src/server/per-minute";

test("a key is counted up to its limit and refused past it", () => {
  const budget = new PerMinute(3, () => 0);
  assert.deepEqual(
    [1, 2, 3, 4, 5].map(() => budget.take("a")),
    [true, true, true, false, false],
  );
});

test("each key has its own count", () => {
  const budget = new PerMinute(1, () => 0);
  assert.equal(budget.take("a"), true);
  assert.equal(budget.take("b"), true);
  assert.equal(budget.take("a"), false);
});

test("a new minute starts every count again", () => {
  let now = 59_999;
  const budget = new PerMinute(1, () => now);
  assert.equal(budget.take("a"), true);
  assert.equal(budget.take("a"), false);
  now = 60_000;
  assert.equal(budget.take("a"), true);
});

test("the first refusal of a minute is the one that is reported", () => {
  const budget = new PerMinute(2, () => 0);
  const reported: boolean[] = [];
  for (let i = 0; i < 5; i++) {
    budget.take("a");
    reported.push(budget.justPassed("a"));
  }
  assert.deepEqual(reported, [false, false, true, false, false]);
  assert.equal(budget.justPassed("never seen"), false);
});
