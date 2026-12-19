import assert from "node:assert/strict";
import { test } from "node:test";
import { OnlineWindow, WINDOW_MS } from "../../src/server/online";

test("a sample that is not a count is refused", () => {
  const w = new OnlineWindow();
  assert.throws(() => w.record(-1, 0), RangeError);
  assert.throws(() => w.record(1.5, 0), RangeError);
});

test("a window publishes its highest sample, unrounded, once it is over", () => {
  const w = new OnlineWindow();
  const t0 = 100 * WINDOW_MS;
  w.record(3, t0);
  w.record(14, t0 + 60_000);
  w.record(8, t0 + WINDOW_MS - 1);
  // Nothing while the first window is still open.
  assert.equal(w.feed(t0 + WINDOW_MS - 1).online, null);
  w.record(40, t0 + WINDOW_MS);
  assert.deepEqual(w.feed(t0 + WINDOW_MS + 1).online, {
    count: 14,
    from: new Date(t0).toISOString(),
    to: new Date(t0 + WINDOW_MS).toISOString(),
  });
  // The open window's samples do not show until it ends.
  w.record(55, t0 + WINDOW_MS + 120_000);
  assert.equal(w.feed(t0 + WINDOW_MS + 120_001).online?.count, 14);
});

test("a figure is withdrawn after a gap and once it is stale", () => {
  const w = new OnlineWindow();
  const t0 = 100 * WINDOW_MS;
  w.record(20, t0);
  w.record(20, t0 + WINDOW_MS);
  assert.equal(w.feed(t0 + WINDOW_MS).online?.count, 20);
  // No sample for the whole next window: the figure is too old to show.
  assert.equal(w.feed(t0 + 2 * WINDOW_MS).online, null);
  // A window skipped between samples publishes nothing.
  w.record(30, t0 + 3 * WINDOW_MS);
  assert.equal(w.feed(t0 + 3 * WINDOW_MS).online, null);
});

test("the feed is versioned", () => {
  assert.deepEqual(new OnlineWindow().feed(Date.now()), { version: 2, online: null });
});
