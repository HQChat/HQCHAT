import assert from "node:assert/strict";
import { test } from "node:test";
import { judge, OBJECTIVES, SloState } from "../../src/sim/slo";
import type { Metrics, Percentiles } from "../../src/sim/stats";

const rtt = (p95: number, n = 100): Percentiles => ({ n, p50: p95 / 2, p95, p99: p95, max: p95 });

/** A good hour, with `over` replacing parts of it. */
function hour(
  over: { counts?: Record<string, number>; ms?: Record<string, Percentiles>; uptimePct?: number | null } = {},
): Metrics {
  return {
    windowMs: 3_600_000,
    counts: { pingsSent: 300, lost: 2, lateAfterLost: 1, corrupted: 0, ...over.counts },
    ms: { "rtt.hqn.online": rtt(400), "rtt.wss.online": rtt(600), ...over.ms },
    uptimePct: over.uptimePct === undefined ? 99.9 : over.uptimePct,
  };
}

const names = (m: Metrics) => judge(m).breaches.map((b) => b.slo);

test("a good hour meets every objective", () => {
  const { met, breaches } = judge(hour());
  assert.deepEqual(breaches, []);
  assert.deepEqual(met.sort(), ["integrity", "latency.hqn", "latency.wss", "loss", "traffic", "uptime"]);
});

test("each objective is missed on its own", () => {
  assert.deepEqual(names(hour({ counts: { pingsSent: OBJECTIVES.minPings - 1 } })), ["traffic"]);
  assert.deepEqual(names(hour({ uptimePct: 98.5 })), ["uptime"]);
  assert.deepEqual(names(hour({ counts: { lost: 10, lateAfterLost: 0 } })), ["loss"]);
  assert.deepEqual(names(hour({ counts: { corrupted: 1 } })), ["integrity"]);
  assert.deepEqual(names(hour({ ms: { "rtt.wss.online": rtt(OBJECTIVES.maxRttP95Ms + 1) } })), ["latency.wss"]);
});

test("an echo that came back late is not missing", () => {
  // 9 of 300 is 3%, but 5 of them came back after being counted lost.
  assert.deepEqual(names(hour({ counts: { lost: 9, lateAfterLost: 5 } })), []);
  // More late echoes than losses this hour (last hour's) counts as none missing.
  assert.deepEqual(names(hour({ counts: { lost: 0, lateAfterLost: 3 } })), []);
});

test("what cannot be judged is neither met nor missed", () => {
  const { met, breaches } = judge(
    hour({
      uptimePct: null,
      ms: { "rtt.hqn.online": rtt(9_000, OBJECTIVES.minRttSamples - 1) },
      counts: { pingsSent: 0 },
    }),
  );
  assert.deepEqual(
    breaches.map((b) => b.slo),
    ["traffic"],
  );
  assert.ok(!met.includes("uptime") && !met.includes("latency.hqn") && !met.includes("loss"));
});

test("a breach is logged every hour it lasts, and its recovery once", () => {
  const s = new SloState();
  const h = (i: number) => new Date(Date.UTC(2026, 11, 8, i));
  assert.deepEqual(s.next(h(0), hour()), { errors: [], infos: [] });
  const bad = hour({ counts: { corrupted: 2 } });
  assert.deepEqual(s.next(h(1), bad).errors, [
    "[sim] slo breach integrity: 2 echoes came back different (objective 0), hour from 2026-12-08T01:00:00.000Z",
  ]);
  assert.equal(s.next(h(2), bad).errors.length, 1);
  assert.deepEqual(s.next(h(3), hour()), {
    errors: [],
    infos: ["[sim] slo recovered integrity, hour from 2026-12-08T03:00:00.000Z"],
  });
  assert.deepEqual(s.next(h(4), hour()).infos, []);
});
