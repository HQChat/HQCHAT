// Turns at reading a large body: the server holds a whole report in memory
// while it reads it, so only so many are read at once, one per account, and
// the rest wait their turn for a moment.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Turns } from "../../src/server/turns";

const release = (t: Awaited<ReturnType<Turns["take"]>>): (() => void) => {
  assert.equal(typeof t, "function", `expected a turn, got ${String(t)}`);
  return t as () => void;
};

test("as many turns as allowed are given at once", async () => {
  const turns = new Turns(2, 1000);
  const a = release(await turns.take("a"));
  const b = release(await turns.take("b"));
  a();
  b();
  release(await turns.take("c"))();
});

test("an owner has one turn, held or waited for", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turns = new Turns(1, 1000);
  const a = release(await turns.take("a"));
  assert.equal(await turns.take("a"), "held");
  const waiting = turns.take("b");
  assert.equal(await turns.take("b"), "held", "waiting in line counts");
  a();
  release(await waiting)();
  release(await turns.take("a"))();
});

test("a turn given back goes to whoever waited longest", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turns = new Turns(1, 1000);
  const a = release(await turns.take("a"));
  const order: string[] = [];
  const b = turns.take("b").then((r) => {
    order.push("b");
    return r;
  });
  const c = turns.take("c").then((r) => {
    order.push("c");
    return r;
  });
  a();
  const gotB = release(await b);
  assert.deepEqual(order, ["b"], "c still waits while b holds the turn");
  gotB();
  release(await c)();
  assert.deepEqual(order, ["b", "c"]);
});

test("a wait that runs out says busy, and leaves the line", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const turns = new Turns(1, 1000);
  const a = release(await turns.take("a"));
  const b = turns.take("b");
  const c = turns.take("c");
  t.mock.timers.tick(1000);
  assert.equal(await b, "busy");
  assert.equal(await c, "busy");
  // Neither is still in line: the turn comes back to the pool, and both may ask again.
  a();
  const again = release(await turns.take("b"));
  assert.equal(await turns.take("b"), "held");
  again();
  release(await turns.take("c"))();
});

test("giving a turn back twice gives it back once", async () => {
  const turns = new Turns(1, 1000);
  const a = release(await turns.take("a"));
  a();
  a();
  const b = release(await turns.take("b"));
  const late = turns.take("c");
  b();
  release(await late)();
});
