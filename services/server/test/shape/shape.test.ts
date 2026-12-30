// The shape of the wire, on a real stack: the two-client scenario runs once
// behind the recorder, and every check is weighed against the list of known
// failures. The report (the verdicts and the bytes of every step) is written
// to SHAPE_OUT, to compare between changes.
//
//   SHAPE_IDLE_S   seconds both clients sit idle (260: four keep-alives at 60 s)
//   SHAPE_SETTLE_S seconds after the first connect before the first invite (30)
//                  Shorter times are for trying the scenario out: the checks
//                  that need the time then fail to measure, and say so.
//   SHAPE_OUT      directory for report.md and events.json

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { BASE_URL, HIDE_URL, HQN_WS_URL, MQTT_URL, stackUp } from "../scenarios/stack";
import { CHECKS, judge } from "./checks";
import { report } from "./report";
import { run } from "./scenario";

/** Checks known to fail today, each with the planned change that fixes it. */
const known = JSON.parse(fs.readFileSync(path.join(__dirname, "expected-failures.json"), "utf8")) as Record<
  string,
  string
>;

const seconds = (name: string, fallback: number) => Number(process.env[name] || fallback) * 1000;

test("the wire gives away only what is known and listed", async (t) => {
  if (!(await stackUp(t))) return;
  const events = await run({
    serverUrl: BASE_URL,
    wssUrl: MQTT_URL,
    ...(HQN_WS_URL ? { sealedWsUrl: HQN_WS_URL } : {}),
    ...(HIDE_URL ? { hideUrl: HIDE_URL } : {}),
    idleMs: seconds("SHAPE_IDLE_S", 260),
    settleMs: seconds("SHAPE_SETTLE_S", 30),
    log: (line) => t.diagnostic(line),
  });

  const results = CHECKS.map((check) => {
    const verdict = check.run(events);
    return { verdict, judgement: judge(check, verdict, known) };
  });
  // Unset, the report goes to a directory made for this run alone: a fixed
  // name under the shared temp directory could be someone else's link.
  const out = process.env.SHAPE_OUT || fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-shape-"));
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "report.md"), report(events, results));
  fs.writeFileSync(path.join(out, "events.json"), JSON.stringify(events));
  t.diagnostic(`report: ${path.join(out, "report.md")}`);

  for (const r of results) t.diagnostic(r.judgement.line);
  const stale = Object.keys(known).filter((id) => !CHECKS.some((c) => c.id === id));
  assert.deepEqual(stale, [], "expected-failures.json names checks that do not exist");
  assert.deepEqual(
    results.filter((r) => !r.judgement.ok).map((r) => r.judgement.line),
    [],
  );
});
