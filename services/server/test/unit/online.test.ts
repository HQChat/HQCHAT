import assert from "node:assert/strict";
import { test } from "node:test";
import { OnlineWindow, onlineRange, WINDOW_MS } from "../../src/server/online";

test("the online count is published as a range, never a number", () => {
  assert.deepEqual(onlineRange(0), { min: 0, max: 9 });
  assert.deepEqual(onlineRange(9), { min: 0, max: 9 });
  assert.deepEqual(onlineRange(10), { min: 10, max: 19 });
  assert.deepEqual(onlineRange(99), { min: 90, max: 99 });
  assert.deepEqual(onlineRange(100), { min: 100, max: 149 });
  assert.deepEqual(onlineRange(999), { min: 950, max: 999 });
  assert.deepEqual(onlineRange(1000), { min: 1000, max: 1099 });
  assert.throws(() => onlineRange(-1), RangeError);
  assert.throws(() => onlineRange(1.5), RangeError);
});

test("a window publishes its highest sample once it is over", () => {
  const w = new OnlineWindow();
  const t0 = 100 * WINDOW_MS;
  w.record(3, t0);
  w.record(14, t0 + 60_000);
  w.record(8, t0 + WINDOW_MS - 1);
  // Nothing while the first window is still open.
  assert.equal(w.feed(t0 + WINDOW_MS - 1).online, null);
  w.record(40, t0 + WINDOW_MS);
  assert.deepEqual(w.feed(t0 + WINDOW_MS + 1).online, {
    min: 10,
    max: 19,
    from: new Date(t0).toISOString(),
    to: new Date(t0 + WINDOW_MS).toISOString(),
  });
  // The open window's samples do not show until it ends.
  w.record(55, t0 + WINDOW_MS + 120_000);
  assert.equal(w.feed(t0 + WINDOW_MS + 120_001).online?.min, 10);
});

test("a figure is withdrawn after a gap and once it is stale", () => {
  const w = new OnlineWindow();
  const t0 = 100 * WINDOW_MS;
  w.record(20, t0);
  w.record(20, t0 + WINDOW_MS);
  assert.equal(w.feed(t0 + WINDOW_MS).online?.min, 20);
  // No sample for the whole next window: the figure is too old to show.
  assert.equal(w.feed(t0 + 2 * WINDOW_MS).online, null);
  // A window skipped between samples publishes nothing.
  w.record(30, t0 + 3 * WINDOW_MS);
  assert.equal(w.feed(t0 + 3 * WINDOW_MS).online, null);
});

test("the feed is versioned", () => {
  assert.deepEqual(new OnlineWindow().feed(Date.now()), { version: 1, online: null });
});
