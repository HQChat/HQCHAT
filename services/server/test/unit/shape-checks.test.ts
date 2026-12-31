// What the shape checks read out of a record (test/shape/measure.ts,
// checks.ts, report.ts), on records written by hand: one as the wire looks
// today, one as it should look once the planned fixes for both modes are in.

import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECKS, judge } from "../shape/checks";
import { bytes, sends, spread, step } from "../shape/measure";
import type { Event } from "../shape/recorder";
import { table } from "../shape/report";

const mark = (t: number, label: string): Event => ({ kind: "mark", t, label });
const chunk = (t: number, flow: string, dir: "up" | "down", n: number): Event => ({
  kind: "chunk",
  t,
  flow,
  conn: 1,
  dir,
  bytes: n,
});

/** Keep-alives on both broker flows at the given seconds into the idle step, each answered at once. */
function beats(at: number[]): Event[] {
  return at.flatMap((s) =>
    ["a.broker", "b.broker"].flatMap((flow) => [
      chunk(100_000 + s * 1000, flow, "up", 18),
      chunk(100_000 + s * 1000 + 20, flow, "down", 18),
    ]),
  );
}

/** A record with the marks the scenario leaves, and `extra` merged in by time. */
function record(extra: Event[]): Event[] {
  const marks = [
    mark(0, "signup"),
    mark(40_000, "invite"),
    mark(45_000, "accept"),
    mark(50_000, "text a>b"),
    mark(55_000, "text b>a"),
    mark(60_000, "absent"),
    mark(63_000, "back"),
    mark(100_000, "idle"),
    mark(400_000, "hide invite"),
    mark(405_000, "hide first text h>a"),
    mark(410_000, "hide text h>a"),
    mark(420_000, "hide long text h>a"),
    mark(430_000, "hide text a>h"),
    mark(440_000, "unfriend"),
    mark(445_000, "end"),
  ];
  return [...marks, ...extra].sort((x, y) => x.t - y.t);
}

/** The wire as measured on 2026-12-23. */
const today = record([
  // The helper bot's key exchange, seconds after the first connect.
  chunk(3_000, "a.broker", "down", 44_148),
  chunk(3_500, "b.broker", "down", 44_150),
  // A text to an absent friend: the ack, then the sender's own frame back.
  chunk(60_100, "a.broker", "up", 510),
  chunk(60_120, "a.broker", "down", 20),
  chunk(60_130, "a.broker", "down", 510),
  // A beat a minute, and the friends list read in step with it.
  ...beats([60, 121, 182, 243]),
  ...[60, 121, 182, 243].flatMap((s) => [
    chunk(100_000 + s * 1000, "a.api", "up", 321),
    chunk(100_000 + s * 1000 + 50, "a.api", "down", 1_400),
  ]),
  // The fallback path shows topic names behind the TLS that ends at the CDN.
  { kind: "seen", t: 46_000, flow: "b.broker", conn: 1, dir: "down", marker: "topic" },
]);

/** A client in hide mode: a fetch every `everyS` seconds through the idle step, then a page for each text. */
function hide(everyS: number, pages: { at: number; bytes: number }[]): Event[] {
  const fetches = [];
  for (let t = 100_000; t < 400_000; t += everyS * 1000) {
    fetches.push(chunk(t, "h.hide", "up", 2_300), chunk(t + 80, "h.hide", "down", 11_000));
  }
  return [...fetches, ...pages.map((p) => chunk(p.at, "h.hide", "up", p.bytes))];
}

const PAGES = [
  { at: 411_200, bytes: 215_000 },
  { at: 422_900, bytes: 160_000 },
];

/** The same run once those fixes are in, with a client in hide mode beside the two. */
const fixed = [
  chunk(1_000, "a.broker", "down", 300),
  chunk(1_200, "b.broker", "down", 300),
  chunk(60_100, "a.broker", "up", 510),
  chunk(60_120, "a.broker", "down", 20),
  ...beats([31, 84, 112, 161, 199, 251]),
];
const after = record([...fixed, ...hide(20, PAGES)]);

test("a step runs from its mark to the next one", () => {
  assert.deepEqual(step(today, "absent"), { from: 60_000, to: 63_000 });
  assert.deepEqual(step(today, "end"), { from: 445_000, to: Number.POSITIVE_INFINITY });
  assert.throws(() => step(today, "no such step"), /no such step/);
});

test("bytes are counted inside a span, by flow and direction", () => {
  const span = step(today, "absent");
  assert.equal(bytes(today, span, { flow: "a.broker", dir: "down" }), 530);
  assert.equal(bytes(today, span, { flow: "a.broker", dir: "up" }), 510);
  assert.equal(bytes(today, span, { flow: /\.api$/ }), 0);
  assert.equal(bytes(today, step(today, "idle"), { flow: /\.api$/ }), 4 * (321 + 1_400));
});

test("chunks close together are one send", () => {
  const list = [
    chunk(0, "a", "up", 100),
    chunk(30, "a", "up", 200),
    chunk(5_000, "a", "up", 18),
    chunk(5_010, "a", "up", 2),
  ].filter((e) => e.kind === "chunk");
  assert.deepEqual(sends(list, 1_000), [
    { t: 0, bytes: 300 },
    { t: 5_000, bytes: 20 },
  ]);
});

test("spread is how far the gaps between sends stray, against their mean", () => {
  assert.equal(spread([0, 60, 120, 180]), 0);
  assert.ok(spread([60, 121, 182, 243])! < 0.05, "a clock with a little noise");
  assert.ok(spread([31, 84, 112, 161, 199, 251])! > 0.4, "drawn at random");
  assert.equal(spread([0, 60, 120]), null, "two gaps do not show a habit");
});

test("every check fails on today's wire and passes once the fixes are in", () => {
  for (const check of CHECKS) {
    const before = check.run(today);
    const then = check.run(after);
    assert.equal(before.pass, false, `${check.id} today: ${before.seen}`);
    assert.equal(then.pass, true, `${check.id} after: ${then.seen}`);
    assert.ok(before.seen.length > 0 && then.seen.length > 0, "a verdict says what was seen");
    assert.match(check.fixedBy, /^\d\.\d /, "names the planned change that turns it green");
  }
  assert.deepEqual(CHECKS.map((c) => c.id).sort(), [
    "fallback-sealed",
    "hide-carrier-only",
    "hide-goes-on",
    "hide-sealed",
    "hide-tap-is-a-page",
    "idle-api-quiet",
    "idle-beat",
    "no-mirror",
    "quiet-start",
  ]);
});

test("a record with no client in hide mode fails every hide check, and says why", () => {
  for (const check of CHECKS.filter((c) => c.id.startsWith("hide-"))) {
    const verdict = check.run(record(fixed));
    assert.equal(verdict.pass, false, check.id);
    assert.match(verdict.seen, /no client in hide mode/, check.id);
  }
});

test("each hide check fails on the one thing it watches", () => {
  const verdict = (id: string, events: Event[]) => CHECKS.find((c) => c.id === id)!.run(record(events));
  const good = [...fixed, ...hide(20, PAGES)];

  // A connection to the gateway, even one that carried nothing.
  const left = verdict("hide-carrier-only", [...good, { kind: "open", t: 2_000, flow: "h.broker", conn: 9 }]);
  assert.equal(left.pass, false);
  assert.match(left.seen, /opened 1 connections/);

  // A topic name in a body.
  const read = verdict("hide-sealed", [
    ...good,
    { kind: "seen", t: 46_000, flow: "h.hide", conn: 1, dir: "up", marker: "topic" },
  ]);
  assert.equal(read.pass, false);
  assert.match(read.seen, /readable in the carrier's bodies/);

  // A minute with nothing: an app that goes silent when nobody writes.
  const silent = verdict("hide-goes-on", [...fixed, ...hide(60, PAGES)]);
  assert.equal(silent.pass, false);
  assert.match(silent.seen, /5 bursts .* longest silence 60 s/);
  // The end of the step counts: bursts that stop early leave a silence too.
  const stopped = verdict("hide-goes-on", [
    ...fixed,
    ...hide(20, PAGES).filter((e) => e.t < 300_000 || e.t >= 400_000),
  ]);
  assert.equal(stopped.pass, false);
  // Too short an idle step proves nothing either way.
  const brief = [
    mark(0, "signup"),
    mark(20_000, "idle"),
    chunk(21_000, "h.hide", "up", 2_300),
    mark(40_000, "hide text h>a"),
    mark(45_000, "end"),
  ];
  assert.match(CHECKS.find((c) => c.id === "hide-goes-on")!.run(brief).seen, /too short/);

  // A message that leaves in a scroll's worth, a page that comes late, and
  // one larger than the profile draws.
  const page = (pages: { at: number; bytes: number }[]) =>
    verdict("hide-tap-is-a-page", [...fixed, ...hide(20, pages)]);
  const none = page([PAGES[0]!, { at: 422_900, bytes: 24_000 }]);
  assert.equal(none.pass, false);
  assert.match(none.seen, /no page opened in the step "hide long text h>a"/);
  const late = page([{ at: 416_000, bytes: 215_000 }, PAGES[1]!]);
  assert.equal(late.pass, false);
  assert.match(late.seen, /6\.0 s after the tap/);
  const heavy = page([PAGES[0]!, { at: 421_000, bytes: 700_000 }]);
  assert.equal(heavy.pass, false);
  assert.match(heavy.seen, /700000 bytes/);
  assert.equal(page(PAGES).pass, true);
});

test("too short an idle time is a failure to measure, not a pass", () => {
  const short = record(beats([60, 121]));
  const verdict = CHECKS.find((c) => c.id === "idle-beat")!.run(short);
  assert.equal(verdict.pass, false);
  assert.match(verdict.seen, /too few/);
});

test("a step too short to show a habit fails to measure: quiet for a few seconds proves nothing", () => {
  // The run cut short: 5 s after sign-up, 20 s of idle time, and a wire that
  // happens to be quiet in both.
  const brief = [
    mark(0, "signup"),
    chunk(1_000, "a.broker", "down", 300),
    chunk(1_200, "b.broker", "down", 300),
    mark(5_000, "invite"),
    mark(10_000, "absent"),
    mark(13_000, "back"),
    mark(20_000, "idle"),
    mark(40_000, "unfriend"),
    mark(45_000, "end"),
  ];
  for (const id of ["quiet-start", "idle-api-quiet"]) {
    const verdict = CHECKS.find((c) => c.id === id)!.run(brief);
    assert.equal(verdict.pass, false, id);
    assert.match(verdict.seen, /too short/, id);
  }
});

test("a known failure is accepted, a new one is not, and a fixed one must leave the list", () => {
  const check = CHECKS[0]!;
  const known = { [check.id]: "1.1 no-poll" };
  assert.equal(judge(check, { pass: true, seen: "x" }, {}).ok, true);
  assert.equal(judge(check, { pass: false, seen: "x" }, {}).ok, false);
  assert.equal(judge(check, { pass: false, seen: "x" }, known).ok, true);
  const fixed = judge(check, { pass: true, seen: "x" }, known);
  assert.equal(fixed.ok, false);
  assert.match(fixed.line, /expected-failures\.json/);
});

test("the report lists every step and flow with what went each way", () => {
  const text = table(today);
  const row = text.split("\n").find((l) => l.includes("| absent ") && l.includes("a.broker"));
  assert.ok(row, "a row for the sender's broker flow in the absent step");
  assert.match(row, /\| 510 \| 530 \|/);
  assert.ok(!text.includes("| absent | b.broker"), "a flow that carried nothing in a step has no row");
  assert.match(text, /\| idle \| a\.api \| 1284 \| 5600 \|/);
});
