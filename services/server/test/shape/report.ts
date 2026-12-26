/** The run as a table to read and to compare between changes: bytes each way, per step and flow. */

import { CHECKS, type Judgement, UNSEEN, type Verdict } from "./checks";
import { bytes, chunks, sends, step, steps } from "./measure";
import type { Event } from "./recorder";

/** A markdown table with a row for every step and flow that carried something. */
export function table(events: readonly Event[]): string {
  const flows = [...new Set(events.flatMap((e) => (e.kind === "chunk" ? [e.flow] : [])))].sort();
  const lines = ["| step | flow | up | down | sends up |", "|---|---|---|---|---|"];
  for (const label of steps(events)) {
    const span = step(events, label);
    for (const flow of flows) {
      const up = bytes(events, span, { flow, dir: "up" });
      const down = bytes(events, span, { flow, dir: "down" });
      if (up + down === 0) continue;
      const count = sends(chunks(events, span, { flow, dir: "up" }), 1_000).length;
      lines.push(`| ${label} | ${flow} | ${up} | ${down} | ${count} |`);
    }
  }
  return lines.join("\n");
}

/** The whole report: the verdicts, what a loopback cannot show, and the table. */
export function report(events: readonly Event[], results: { verdict: Verdict; judgement: Judgement }[]): string {
  const verdicts = CHECKS.map((check, i) => {
    const r = results[i]!;
    const state = r.verdict.pass ? "passes" : "fails";
    return `| ${check.title} | ${state} | ${r.verdict.seen} | ${check.fixedBy} |`;
  });
  return [
    "## Shape of the wire",
    "",
    "| check | now | seen | turns green with |",
    "|---|---|---|---|",
    ...verdicts,
    "",
    "Not visible on a loopback:",
    "",
    ...UNSEEN.map((u) => `- ${u.title} (${u.why})`),
    "",
    "### Bytes by step",
    "",
    table(events),
    "",
  ].join("\n");
}
