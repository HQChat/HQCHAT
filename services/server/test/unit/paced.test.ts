// The pace of graph nudges: one per account per second. A nudge says only
// "read your lists again", so a burst of them to one account is one nudge,
// but the last change must still be told: a held nudge is sent, never dropped.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Paced } from "../../src/server/paced";

test("the first call for a key runs at once, and each key has its own window", () => {
  const sent: string[] = [];
  const paced = new Paced(1000, () => 0);
  assert.equal(
    paced.run("a", () => sent.push("a")),
    true,
  );
  assert.equal(
    paced.run("b", () => sent.push("b")),
    true,
  );
  assert.deepEqual(sent, ["a", "b"]);
});

test("calls inside the window become one, sent when the window ends", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const sent: number[] = [];
  const paced = new Paced(1000, () => now);
  paced.run("a", () => sent.push(now));
  now = 300;
  for (let i = 0; i < 50; i++) {
    assert.equal(
      paced.run("a", () => sent.push(now)),
      false,
    );
  }
  assert.deepEqual(sent, [0], "nothing more went out inside the window");
  now = 999;
  t.mock.timers.tick(699);
  assert.deepEqual(sent, [0]);
  now = 1000;
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [0, 1000], "the held call went out once, at the window's end");
});

test("the held call opens a window of its own", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const sent: number[] = [];
  const paced = new Paced(1000, () => now);
  paced.run("a", () => sent.push(now));
  paced.run("a", () => sent.push(now));
  now = 1000;
  t.mock.timers.tick(1000);
  now = 1500;
  paced.run("a", () => sent.push(now));
  assert.deepEqual(sent, [0, 1000], "a call half a second after the held one waits too");
  now = 2000;
  t.mock.timers.tick(500);
  assert.deepEqual(sent, [0, 1000, 2000]);
});

test("a key whose window is over runs at once again", () => {
  let now = 0;
  const sent: number[] = [];
  const paced = new Paced(1000, () => now);
  paced.run("a", () => sent.push(now));
  now = 1000;
  assert.equal(
    paced.run("a", () => sent.push(now)),
    true,
  );
  assert.deepEqual(sent, [0, 1000]);
});

test("keys whose window is over are forgotten once there are many", () => {
  let now = 0;
  const paced = new Paced(1000, () => now);
  for (let i = 0; i < 5000; i++) paced.run(`k${i}`, () => {});
  now = 2000;
  paced.run("fresh", () => {});
  const held = (paced as unknown as { free: Map<string, number> }).free;
  assert.deepEqual([...held.keys()], ["fresh"]);
});
