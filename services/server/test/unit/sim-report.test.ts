/**
 * The sim report's log line (src/sim/report.ts `logLine`): what the log
 * shipper forwards each hour for the sim dashboard (docs/runbooks/logs.md).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { LOG_MARKER, logLine } from "../../src/sim/report";

const HOUR = 3_600_000;

test("a report row logs as one flat line of plain field names", () => {
  const line = logLine({
    hour: new Date(Date.UTC(2026, 11, 8, 13)),
    sim: "all",
    metrics: {
      windowMs: HOUR,
      counts: { pingsSent: 4, "delivery.text.sent": 2 },
      ms: { "rtt.hqn.online": { n: 4, p50: 120, p95: 300, p99: 310, max: 310 } },
      uptimePct: 99.5,
    },
  });
  assert.ok(line.startsWith(LOG_MARKER));
  assert.ok(!line.includes("\n"));
  assert.deepEqual(JSON.parse(line.slice(LOG_MARKER.length)), {
    pingsSent: 4,
    delivery_text_sent: 2,
    ms_rtt_hqn_online_n: 4,
    ms_rtt_hqn_online_p50: 120,
    ms_rtt_hqn_online_p95: 300,
    ms_rtt_hqn_online_p99: 310,
    ms_rtt_hqn_online_max: 310,
    hour: "2026-12-08T13:00:00.000Z",
    sim: "all",
    windowMs: HOUR,
    uptimePct: 99.5,
  });
});

test("no counter can take the row's own fields", () => {
  const line = logLine({
    hour: new Date(0),
    sim: "echo_01",
    metrics: { windowMs: HOUR, counts: { sim: 9, hour: 1 }, ms: {}, uptimePct: null },
  });
  const o = JSON.parse(line.slice(LOG_MARKER.length));
  assert.equal(o.sim, "echo_01");
  assert.equal(o.hour, "1970-01-01T00:00:00.000Z");
  assert.equal(o.uptimePct, null);
});
