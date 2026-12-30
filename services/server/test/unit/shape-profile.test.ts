// The fit of hide mode's profile from recordings (test/shape/profile.ts), and
// the profile that is kept beside the core: the one the apps are built with.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { validProfile } from "../../src/server/transport-config";
import { type Burst, fit, kindOf, parseBursts, quantiles, render, spanned } from "../shape/profile";

const REFERENCE = path.join(__dirname, "../shape/reference/feed-site-2026-12-26.txt");
const KEPT = path.join(__dirname, "../../../../core/hqchat-engine/profiles/feed-site.json");

const burst = (start: number, lasts: number, up: number, down: number): Burst => ({ start, lasts, up, down });

test("a recording's table is read as bursts, and nothing else on the page is", () => {
  const bursts = parseBursts(fs.readFileSync(REFERENCE, "utf8"));
  assert.equal(bursts.length, 11);
  assert.deepEqual(bursts[0], burst(0, 2400, 193_791, 640_552));
  assert.deepEqual(bursts[4], burst(26_300, 300, 2336, 10_984));
  assert.deepEqual(parseBursts("# a note\nbursts: start s\n1 2 3\n-1 0 5 5\nx y z w\n 1.5 0.25 10 20 3\n"), [
    burst(1500, 250, 10, 20),
  ]);
});

test("a burst is a page, a scroll, a fetch, a post or noise by its bytes each way", () => {
  assert.equal(kindOf(burst(0, 0, 193_791, 640_552)), "open");
  assert.equal(kindOf(burst(0, 0, 65_536, 65_536)), "open");
  assert.equal(kindOf(burst(0, 0, 7954, 550_209)), "scroll");
  assert.equal(kindOf(burst(0, 0, 65_535, 65_536)), "scroll");
  assert.equal(kindOf(burst(0, 0, 2336, 10_984)), "fetch");
  assert.equal(kindOf(burst(0, 0, 300_000, 20_000)), "post");
  assert.equal(kindOf(burst(0, 0, 0, 44)), null);
  assert.equal(kindOf(burst(0, 0, 500, 524)), "fetch");
});

test("quantiles are nine values from the lowest to the highest", () => {
  assert.deepEqual(quantiles([5]), [5, 5, 5, 5, 5, 5, 5, 5, 5]);
  assert.deepEqual(quantiles([0, 800]), [0, 100, 200, 300, 400, 500, 600, 700, 800]);
  assert.deepEqual(quantiles([9, 1, 5]), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(spanned(70, 140), [70, 79, 88, 96, 105, 114, 123, 131, 140]);
  assert.throws(() => quantiles([]), /no values/);
});

test("the profile kept beside the core is the fit of the reference recording", () => {
  const fitted = fit([parseBursts(fs.readFileSync(REFERENCE, "utf8"))]);
  assert.equal(render(fitted), fs.readFileSync(KEPT, "utf8"));
  assert.deepEqual(fitted.basis, { recordings: 1, open: 2, scroll: 7, fetch: 1, post: 0 });
  assert.deepEqual(fitted.notes, [
    "open was recorded 2 time(s): spread by ±30%",
    "fetch was recorded 1 time(s): spread by ±30%",
    "no post was recorded: post is open",
  ]);
  // The pauses are the quiet between a burst's last packet and the next
  // burst's first, noise left out.
  assert.deepEqual(fitted.pause, [1300, 3400, 4500, 5000, 6500, 6800, 8900, 9500, 16_000]);
  assert.ok(validProfile(fitted), "and it is one the server serves");
});

test("several recordings are fitted together, and a kind seen often is not spread", () => {
  const session = (shift: number): Burst[] => [
    burst(0, 1000, 200_000 + shift, 600_000),
    burst(5000, 100, 8000, 500_000 + shift),
    burst(9000, 200, 2000, 10_000),
    burst(20_000, 900, 300_000, 20_000 + shift),
    burst(30_000, 100, 9000, 700_000),
  ];
  const fitted = fit([0, 1000, 2000, 3000].map(session));
  assert.deepEqual(fitted.basis, { recordings: 4, open: 4, scroll: 8, fetch: 4, post: 4 });
  assert.deepEqual(fitted.notes, []);
  assert.equal(fitted.open.up[0], 200_000);
  assert.equal(fitted.open.up[8], 203_000);
  assert.equal(fitted.post.up[0], 300_000);
  assert.equal(fitted.post.down[8], 23_000);
  // One request for every 192 KiB an answer brings, and one more.
  assert.equal(fitted.fetch.requests[4], 2);
  assert.equal(fitted.scroll.requests[8], 5);
  // The pause before each burst: 4000, 3900, 10 800 and 9100 ms, four times.
  assert.equal(fitted.pause[0], 3900);
  assert.equal(fitted.pause[8], 10_800);
});

test("a recording with no fetch borrows the scrolls, and says so", () => {
  const fitted = fit([
    [
      burst(0, 1000, 200_000, 600_000),
      burst(5000, 100, 8000, 500_000),
      burst(9000, 100, 9000, 700_000),
      burst(9050, 0, 10, 20),
    ],
  ]);
  assert.deepEqual(fitted.fetch.down, fitted.scroll.down);
  assert.ok(fitted.notes.includes("no fetch was recorded: fetch is scroll"));
  assert.ok(fitted.notes.includes("no post was recorded: post is open"));
  // Bursts that overlap leave no pause under zero.
  const close = fit([[burst(0, 9000, 200_000, 600_000), burst(5000, 100, 8000, 500_000)]]);
  assert.deepEqual(close.pause, [0, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test("recordings that hold no page, no scroll or no pause fit nothing", () => {
  assert.throws(() => fit([[burst(0, 100, 8000, 500_000)]]), /no open burst/);
  assert.throws(() => fit([[burst(0, 100, 200_000, 600_000)]]), /no scroll burst/);
  assert.throws(() => fit([[burst(0, 100, 200_000, 600_000)], [burst(0, 100, 8000, 500_000)]]), /no pause/);
  assert.throws(() => fit([]), /no open burst/);
});
