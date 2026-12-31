// The pass mark of hide mode, on paper (test/shape/classifier.ts): sessions
// made by the apps' own sending rule, summed up as a viewer of the network
// would, and a classifier that tries to tell two kinds apart.
//
// Each test names what must not show, or what is known to show. The numbers
// do not change from run to run: every session and every draw is seeded.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { core, type ShapeWrite } from "@hqchat/common/core";
import {
  burstFeatures,
  burstsOf,
  guess,
  seeded,
  sessionFeatures,
  told,
  toldLeavingOneOut,
  train,
} from "../shape/classifier";
import { fit, kindOf, parseBursts } from "../shape/profile";

const REFERENCE = path.join(__dirname, "../shape/reference/feed-site-2026-12-26.txt");
const KEPT = path.join(__dirname, "../../../../core/hqchat-engine/profiles/feed-site.json");

/** Ten minutes of one person's session. */
const SESSION_MS = 600_000;
/** Sessions of each kind: half train the classifier, half are guessed. */
const SESSIONS = 1200;
/** A text message as it crosses the stream, and the receipt that answers one. */
const MESSAGE_BYTES = 22_086;
const RECEIPT_BYTES = 420;
/** A coin, give or take what 1200 guesses allow: three and a half times their spread. */
const COIN = 0.55;

/**
 * What one person does in a session: between three and twelve taps at
 * moments of their own. Each tap writes `bytes`; with `receipts`, the app
 * also writes a receipt some seconds after each, as it does for a message
 * that arrived.
 */
function taps(random: () => number, bytes: number, receipts: boolean): ShapeWrite[] {
  const count = 3 + Math.floor(random() * 10);
  const writes: ShapeWrite[] = [];
  for (let i = 0; i < count; i++) {
    const at = Math.floor(random() * (SESSION_MS - 30_000));
    writes.push({ at, bytes, urgent: true });
    if (receipts) writes.push({ at: at + 1000 + Math.floor(random() * 20_000), bytes: RECEIPT_BYTES, urgent: false });
  }
  return writes.sort((a, b) => a.at - b.at);
}

/** `SESSIONS` sessions, each summed up; `first` keeps the kinds' seeds apart. */
function sessions(first: number, writes: (random: () => number) => ShapeWrite[]): number[][] {
  return Array.from({ length: SESSIONS }, (_, i) =>
    sessionFeatures(core.shapeSimulate(null, BigInt(first + i), SESSION_MS, writes(seeded(first + i)))),
  );
}

/** People who tap and write nothing: they come back to the app, and read. */
const silent = () => sessions(100_000, (random) => taps(random, 0, false));

test("someone who talks is not told from someone who only taps", () => {
  const talking = sessions(200_000, (random) => taps(random, MESSAGE_BYTES, true));
  const share = told(talking, silent());
  assert.ok(share <= COIN && share >= 1 - COIN, `told apart ${share} of the time`);
});

test("someone who is written to is not told from someone nobody writes to", () => {
  // No tap at all: only what the app writes on its own, for what arrives.
  const answering = (random: () => number): ShapeWrite[] =>
    taps(random, RECEIPT_BYTES, false).map((w) => ({ ...w, urgent: false }));
  const share = told(
    sessions(300_000, answering),
    sessions(400_000, () => []),
  );
  assert.ok(share <= COIN && share >= 1 - COIN, `told apart ${share} of the time`);
});

test("the classifier is not blind: it tells what hide mode is known to show", () => {
  // That the person did something: a tap opens a page.
  const untouched = sessions(400_000, () => []);
  assert.ok(told(silent(), untouched) >= 0.95, "a session with taps from one without");
  // That something large went up: what a page cannot carry is followed by posts.
  const uploading = sessions(500_000, (random) => taps(random, 600_000, false));
  assert.ok(told(uploading, silent()) >= 0.95, "a photo going up from a tap that writes nothing");
});

test("a session's bursts are not told from the recording's", () => {
  // The recording: a page, scrolls, a second page, in 82 seconds.
  const recorded = parseBursts(fs.readFileSync(REFERENCE, "utf8")).filter((b) => kindOf(b) !== null);
  assert.equal(recorded.length, 10);
  // The same on paper, many times: a person who opens the app, stays, and
  // taps once.
  const random = seeded(5);
  const made = Array.from({ length: 400 }, (_, i) => {
    const tap = { at: 30_000 + Math.floor(random() * 50_000), bytes: 0, urgent: true };
    return burstsOf(core.shapeSimulate(null, BigInt(600_000 + i), 82_000, [tap]));
  });
  const pool = made.flat().map(burstFeatures);
  const share = toldLeavingOneOut(recorded.map(burstFeatures), pool, 60, seeded(9));
  // Ten recorded bursts say little: this is "not plainly apart", no more.
  assert.ok(share <= 0.65, `told apart ${share} of the time`);

  // Measured as the recording was, what was made gives the profile back:
  // the middle of every number a recording yields, within a quarter.
  const kept = JSON.parse(fs.readFileSync(KEPT, "utf8"));
  const again = fit(made);
  const middle = (values: number[]) => values[4] ?? 0;
  for (const kind of ["open", "scroll", "fetch"] as const) {
    for (const field of ["up", "down", "lasts"] as const) {
      const [was, is] = [middle(kept[kind][field]), middle(again[kind][field])];
      assert.ok(Math.abs(is - was) <= was / 4, `${kind}.${field}: ${was} in the profile, ${is} measured`);
    }
  }
  const [was, is] = [middle(kept.pause), middle(again.pause)];
  assert.ok(Math.abs(is - was) <= was / 4, `pause: ${was} in the profile, ${is} measured`);
});

test("no two sessions make the same bursts", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const bursts = burstsOf(core.shapeSimulate(null, BigInt(700_000 + i), 60_000, []));
    seen.add(JSON.stringify(bursts.slice(0, 3)));
  }
  assert.equal(seen.size, 500, "not even their first three");
});

test("a recording is cut into bursts where the wire is quiet for a second", () => {
  const shots = [
    { at: 0, up: 10, down: 100 },
    { at: 400, up: 20, down: 200 },
    { at: 1400, up: 30, down: 300 },
    { at: 2401, up: 40, down: 400 },
  ];
  assert.deepEqual(burstsOf(shots), [
    { start: 0, lasts: 1400, up: 60, down: 600 },
    { start: 2401, lasts: 0, up: 40, down: 400 },
  ]);
  assert.deepEqual(burstsOf(shots, 300).length, 4);
  assert.deepEqual(burstsOf([]), []);
  // One request, and none: a session with nothing to measure still sums up.
  assert.equal(sessionFeatures([{ at: 0, up: 1024, down: 2048 }]).length, sessionFeatures([]).length);
  assert.ok(sessionFeatures([]).every(Number.isFinite));
});

test("the classifier learns what is there to learn, and nothing from nothing", () => {
  const random = seeded(1);
  const near = (centre: number) => Array.from({ length: 200 }, () => [centre + random(), random()]);
  // Two kinds a unit apart in their first number.
  assert.ok(told(near(0), near(1.5)) >= 0.9);
  // Two kinds with the same level and another spread: the squares show it.
  const wide = Array.from({ length: 200 }, () => [(random() - 0.5) * 8, random()]);
  const narrow = Array.from({ length: 200 }, () => [random() - 0.5, random()]);
  assert.ok(told(wide, narrow) >= 0.75);
  // The same kind twice.
  const share = told(near(0), near(0));
  assert.ok(share > 0.4 && share < 0.6, `${share}`);
  // A number that never varies does not break the scaling.
  const flat = train(
    [
      [1, 5],
      [2, 5],
      [3, 5],
      [4, 5],
    ],
    [0, 0, 1, 1],
  );
  assert.equal(guess(flat, [0, 5]), 0);
  assert.equal(guess(flat, [5, 5]), 1);
  // With few samples of one kind, each is left out in turn.
  const few = near(0).slice(0, 8);
  assert.ok(toldLeavingOneOut(few, near(3), 5, seeded(2)) >= 0.9);
  const same = toldLeavingOneOut(few, near(0), 20, seeded(3));
  assert.ok(same > 0.3 && same < 0.7, `${same}`);
});
