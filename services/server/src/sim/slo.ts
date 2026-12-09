/**
 * The sim fleet's service-level objectives (docs/runbooks/sim.md#alerts).
 * Every hour the fleet's `all` row is held against them. Each objective it
 * misses is logged as one `[sim] slo breach` error line, and one it meets
 * again as a `[sim] slo recovered` line. Better Stack alerts on those lines.
 * That the sim node stopped reporting at all is the one alert it cannot raise
 * itself: Better Stack watches for the missing `[sim] report` lines instead.
 *
 * The targets are first estimates, to be tuned against real hours.
 */

import type { Metrics } from "./stats";

export const OBJECTIVES = {
  /** The fleet sends pings at all: about 300 an hour when every sim has friends. */
  minPings: 30,
  /** Share of the window the fleet was connected, leaving out chosen time away. */
  minUptimePct: 99,
  /** Pings with no echo after five minutes, less those whose echo came later, as a share of pings sent. */
  maxMissingPct: 2,
  /** Round trip to an online friend, p95, per transport. */
  maxRttP95Ms: 3_000,
  /** Fewest round trips for a p95 to count. */
  minRttSamples: 20,
} as const;

export interface Breach {
  slo: string;
  detail: string;
}

const pct = (n: number) => `${Math.round(n * 100) / 100}%`;

/**
 * The objectives `m` misses, by name. One that cannot be judged (too few
 * samples, or a fleet away throughout) is neither met nor missed, and is left
 * out of both lists.
 */
export function judge(m: Metrics): { met: string[]; breaches: Breach[] } {
  const met: string[] = [];
  const breaches: Breach[] = [];
  const check = (slo: string, ok: boolean, detail: string) => (ok ? met.push(slo) : breaches.push({ slo, detail }));
  const c = (k: string) => m.counts[k] ?? 0;
  const o = OBJECTIVES;

  const sent = c("pingsSent");
  check("traffic", sent >= o.minPings, `${sent} pings sent (objective ≥ ${o.minPings})`);

  if (m.uptimePct !== null) {
    check("uptime", m.uptimePct >= o.minUptimePct, `${pct(m.uptimePct)} connected (objective ≥ ${o.minUptimePct}%)`);
  }

  // Too few pings and one missing echo is several percent: traffic is the breach then.
  if (sent >= o.minPings) {
    const missing = Math.max(0, c("lost") - c("lateAfterLost"));
    const share = (100 * missing) / sent;
    check(
      "loss",
      share <= o.maxMissingPct,
      `${missing} of ${sent} pings missing, ${pct(share)} (objective ≤ ${o.maxMissingPct}%)`,
    );
  }

  const corrupted = c("corrupted");
  check("integrity", corrupted === 0, `${corrupted} echoes came back different (objective 0)`);

  for (const t of ["hqn", "wss"] as const) {
    const p = m.ms[`rtt.${t}.online`];
    if (!p || p.n < o.minRttSamples) continue;
    check(
      `latency.${t}`,
      p.p95 <= o.maxRttP95Ms,
      `round trip p95 ${p.p95} ms over ${p.n} pings (objective ≤ ${o.maxRttP95Ms} ms)`,
    );
  }
  return { met, breaches };
}

/** The objectives breached in the last judged hour, to tell a new breach from a recovery. */
export class SloState {
  private breached = new Set<string>();

  /** The lines to log for an hour: every breach, and every recovery since the hour before. */
  next(hour: Date, m: Metrics): { errors: string[]; infos: string[] } {
    const { met, breaches } = judge(m);
    const at = hour.toISOString();
    const errors = breaches.map((b) => `[sim] slo breach ${b.slo}: ${b.detail}, hour from ${at}`);
    const infos = met.filter((s) => this.breached.has(s)).map((s) => `[sim] slo recovered ${s}, hour from ${at}`);
    for (const s of met) this.breached.delete(s);
    for (const b of breaches) this.breached.add(b.slo);
    return { errors, infos };
  }
}
