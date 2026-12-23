// The Sims page reads rows another role wrote on another host, and an operator
// acts on what it says: a report that stopped coming must not read as "fine",
// and a key from the database must not become markup.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bucketLabel,
  byHour,
  counterLabel,
  duration,
  expectedHour,
  grouped,
  readMetrics,
  simPage,
  status,
} from "../../src/admin/sim-views";
import type { Page } from "../../src/admin/views";

const HOUR = 3_600_000;
const at = (iso: string) => new Date(iso);

function metrics(counts: Record<string, number> = {}) {
  return {
    windowMs: HOUR,
    counts: {
      pingsSent: 300,
      echoesBack: 299,
      lost: 2,
      lateAfterLost: 1,
      late: 3,
      "sent.ping": 300,
      "dials.hqn": 4,
      "invitesSent.sims": 5,
      "accepted.sims": 2,
      connects: 12,
      ...counts,
    },
    ms: {
      "rtt.hqn.online": { n: 150, p50: 180, p95: 420, p99: 900, max: 1500 },
      "rtt.wss.online": { n: 148, p50: 210, p95: 2400, p99: 2900, max: 3100 },
    },
    uptimePct: 99.7,
  };
}

const row = (hour: string, sim: string, m: unknown = metrics()) => ({ hour: at(hour), sim, metrics: m });

const page = (now: string): Page => ({
  title: "Sims",
  stats: { users: 3, openReports: 0, bans: 0 },
  csrf: "t",
  now: at(now),
});

test("readMetrics keeps what the sim writes and drops every other shape", () => {
  const m = readMetrics({
    windowMs: HOUR,
    counts: { pingsSent: 7, bad: "9", worse: Number.NaN, nested: { a: 1 } },
    ms: { ok: { n: 1, p50: 2, p95: 3, p99: 4, max: 5 }, short: { n: 1, p50: 2 }, text: "x" },
    uptimePct: "100",
  });
  assert.deepEqual(m, {
    windowMs: HOUR,
    counts: { pingsSent: 7 },
    ms: { ok: { n: 1, p50: 2, p95: 3, p99: 4, max: 5 } },
    uptimePct: null,
  });
  for (const junk of [null, 7, "x", [], [1, 2]]) {
    assert.deepEqual(readMetrics(junk), { windowMs: 0, counts: {}, ms: {}, uptimePct: null });
  }
});

test("byHour groups rows into hours, newest first, the fleet's row apart from the sims", () => {
  const hours = byHour([
    row("2026-12-23T13:00:00Z", "all"),
    row("2026-12-23T14:00:00Z", "echo_02"),
    row("2026-12-23T14:00:00Z", "all"),
    row("2026-12-23T14:00:00Z", "echo_01"),
  ]);
  assert.deepEqual(
    hours.map((h) => [h.hour.toISOString(), h.all !== null, h.sims.map((s) => s.name)]),
    [
      ["2026-12-23T14:00:00.000Z", true, ["echo_01", "echo_02"]],
      ["2026-12-23T13:00:00.000Z", true, []],
    ],
  );
});

test("the newest hour expected leaves the report five minutes to arrive", () => {
  assert.equal(expectedHour(at("2026-12-23T15:04:59Z")).toISOString(), "2026-12-23T13:00:00.000Z");
  assert.equal(expectedHour(at("2026-12-23T15:05:00Z")).toISOString(), "2026-12-23T14:00:00.000Z");
  assert.equal(expectedHour(at("2026-12-23T15:59:59Z")).toISOString(), "2026-12-23T14:00:00.000Z");
});

test("status tells no report, a node gone silent, a missed objective and a good hour apart", () => {
  const now = at("2026-12-23T15:20:00Z");
  assert.deepEqual(status([], now), { kind: "none" });
  // Per-sim rows without the fleet's row are not a report.
  assert.deepEqual(status(byHour([row("2026-12-23T14:00:00Z", "echo_01")]), now), { kind: "none" });

  const stale = status(byHour([row("2026-12-23T11:00:00Z", "all")]), now);
  assert.deepEqual(stale, { kind: "silent", last: at("2026-12-23T11:00:00Z"), missed: 3 });

  const lossy = status(byHour([row("2026-12-23T14:00:00Z", "all", metrics({ lost: 21 }))]), now);
  assert.equal(lossy.kind, "breach");
  // 20 of 300 missing is over the objective, and the page marks the figure.
  assert.match(
    simPage(page("2026-12-23T15:20:00Z"), [row("2026-12-23T14:00:00Z", "all", metrics({ lost: 21 }))]).value,
    /<td class="num bad">20 \(6\.67%\)<\/td>/,
  );
  assert.deepEqual(lossy.kind === "breach" && lossy.breaches.map((b) => b.slo), ["loss"]);

  assert.deepEqual(status(byHour([row("2026-12-23T14:00:00Z", "all")]), now), {
    kind: "ok",
    hour: at("2026-12-23T14:00:00Z"),
  });
});

test("durations read in the unit a person would use", () => {
  assert.equal(duration(0), "0 ms");
  assert.equal(duration(849.6), "850 ms");
  assert.equal(duration(2449), "2.4 s");
  assert.equal(duration(186_000), "3.1 min");
});

test("buckets and counters are named in words, and an unknown key stays as it is", () => {
  assert.equal(bucketLabel("rtt.hqn.online"), "Ping until its echo, over hqn/1, friend online");
  assert.equal(bucketLabel("rtt.wss.offline"), "Ping until its echo, over WebSocket, friend offline");
  assert.equal(bucketLabel("delivered.echoReal"), "An echo to a real user: until marked delivered");
  assert.equal(bucketLabel("connect.away"), "Connecting after time away");
  assert.equal(bucketLabel("something.else.entirely.new"), "something.else.entirely.new");
  assert.equal(bucketLabel("constructor"), "constructor");

  assert.equal(counterLabel("pingsSent"), "Pings sent");
  assert.equal(counterLabel("invitesSent.real"), "Invites sent to real users");
  assert.equal(counterLabel("delivery.ping.delivered"), 'A ping reached "delivered"');
  assert.equal(counterLabel("failed.invite.429"), 'Request "invite" refused with HTTP 429');
  assert.equal(counterLabel("dials.wss"), "Dials over WebSocket");
  assert.equal(counterLabel("toString"), "toString");
  assert.equal(counterLabel("dropped.queue_full"), "dropped.queue_full");
});

test("counters come under their headings, and one nobody listed is still shown", () => {
  const groups = grouped({ pingsSent: 1, "sent.ping": 1, "accepted.real": 2, connects: 3, lost: 4, "dropped.x": 5 });
  assert.deepEqual(
    groups.map((g) => [g.title, g.rows.map(([k]) => k)]),
    [
      ["Messages", ["pingsSent", "sent.ping"]],
      ["Friends and invites", ["accepted.real"]],
      ["Connection", ["connects"]],
      ["Problems", ["lost"]],
      ["Other", ["dropped.x"]],
    ],
  );
  assert.deepEqual(grouped({}), []);
});

test("the page shows the latest hour's figures, each sim, and the hours with no report", () => {
  const body = simPage(page("2026-12-23T15:20:00Z"), [
    row("2026-12-23T14:00:00Z", "all"),
    row("2026-12-23T14:00:00Z", "echo_01", metrics({ pingsSent: 31 })),
    row("2026-12-23T12:00:00Z", "all", metrics({ corrupted: 1 })),
  ]).value;

  assert.match(body, /<a href="\/sim" class="on">Sims<\/a>/);
  assert.match(body, /<meta http-equiv="refresh" content="300">/);
  assert.match(body, /Every objective met in the hour from 2026-12-23 14:00 UTC/);
  assert.match(body, /<th>Pings sent<\/th><td class="num">300<\/td>/);
  // 2 lost, 1 of them echoed later: 1 of 300 missing, within the objective.
  assert.match(body, /<td class="num">1 \(0\.33%\)<\/td>/);
  assert.match(body, /Ping until its echo, over hqn\/1, friend online <code class="muted">rtt\.hqn\.online<\/code>/);
  assert.match(body, /<td class="num">420 ms<\/td>/);
  assert.match(body, /Invites sent to sims <code class="muted">invitesSent\.sims<\/code><\/td><td class="num">5<\/td>/);
  assert.match(body, /<td>echo_01<\/td>\s*<td>hqn\/1<\/td>\s*<td class="num">31<\/td>/);
  // 13:00 has no row; 12:00 has one that missed an objective.
  assert.match(body, /<td class="nowrap">12-23 13:00<\/td><td colspan="7" class="bad">no report<\/td>/);
  assert.match(body, /<td class="nowrap">12-23 12:00<\/td>[\s\S]*?<span class="tag bad">integrity<\/span>/);
  assert.equal(body.match(/no report<\/td>/g)?.length, 22);
});

test("a node that stopped reporting is said to have stopped, not shown as fine", () => {
  const body = simPage(page("2026-12-23T15:20:00Z"), [row("2026-12-23T09:00:00Z", "all")]).value;
  assert.match(body, /The sim node has stopped reporting: 5 hour\(s\) missing/);
  assert.doesNotMatch(body, /Every objective met/);

  const none = simPage(page("2026-12-23T15:20:00Z"), []).value;
  assert.match(none, /No report in the last 24 hours/);
  assert.doesNotMatch(none, /Latest report/);
});

test("keys and names from the database are escaped", () => {
  const hostile = "<img src=x onerror=alert(1)>";
  const m = { ...metrics({ [hostile]: 1 }), ms: { [hostile]: { n: 1, p50: 1, p95: 1, p99: 1, max: 1 } } };
  const body = simPage(page("2026-12-23T15:20:00Z"), [
    row("2026-12-23T14:00:00Z", "all", m),
    row("2026-12-23T14:00:00Z", hostile, m),
  ]).value;
  assert.doesNotMatch(body, /<img/);
  assert.equal(body.match(/&lt;img src=x onerror=alert\(1\)&gt;/g)?.length, 5);
});
