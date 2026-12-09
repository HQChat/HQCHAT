/**
 * The hourly report: at the top of every UTC hour (or every SIM_REPORT_MS, for
 * a local run), each sim's window rolls up into one `sim_reports` row, plus an
 * `all` row for the fleet. A row that cannot be written waits for the next
 * hour; the role may only insert, so a row once written stays as it was.
 */

import { logger } from "@hqchat/common/logger";
import type { Sim } from "./sim";
import { SloState } from "./slo";
import { type Metrics, merge, summarise } from "./stats";

export interface Row {
  hour: Date;
  sim: string;
  metrics: Metrics;
}

/** Rows kept for a later attempt while the database is unreachable: a day's worth. */
const MAX_PENDING_ROWS = 24 * 12;

/** Rolls every sim's window into its row and the fleet's `all` row. */
export function rows(sims: readonly Sim[], hour: Date): Row[] {
  const windows = sims.map((s) => ({ handle: s.handle, ...s.roll() }));
  const out: Row[] = windows.map((w) => ({
    hour,
    sim: w.handle,
    metrics: summarise(w.raw, w.windowMs, w.connectedMs, w.presentMs),
  }));
  const sum = (f: (w: (typeof windows)[number]) => number) => windows.reduce((n, w) => n + f(w), 0);
  out.push({
    hour,
    sim: "all",
    metrics: summarise(
      merge(windows.map((w) => w.raw)),
      Math.max(0, ...windows.map((w) => w.windowMs)),
      sum((w) => w.connectedMs),
      sum((w) => w.presentMs),
    ),
  });
  return out;
}

/** What starts a report row's log line, for the log shipper to pick out. */
export const LOG_MARKER = "[sim] report ";

/**
 * A row as one flat JSON log line: `counts.x.y` becomes `x_y` and the
 * percentiles of `ms.a.b` become `ms_a_b_p50`…`ms_a_b_max`, so the log sink can
 * chart a field by its plain name. The same counts and milliseconds as the
 * row, nothing more.
 */
export function logLine(r: Row): string {
  const key = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");
  const flat: Record<string, string | number | null> = {};
  for (const [k, n] of Object.entries(r.metrics.counts)) flat[key(k)] = n;
  for (const [k, p] of Object.entries(r.metrics.ms)) {
    for (const q of ["n", "p50", "p95", "p99", "max"] as const) flat[`ms_${key(k)}_${q}`] = p[q];
  }
  // Last, so no counter can take the row's own fields.
  Object.assign(flat, {
    hour: r.hour.toISOString(),
    sim: r.sim,
    windowMs: r.metrics.windowMs,
    uptimePct: r.metrics.uptimePct,
  });
  return LOG_MARKER + JSON.stringify(flat);
}

/** The start of the window that ends at `at`, on the `periodMs` grid. */
export function windowStart(at: number, periodMs: number): Date {
  return new Date(Math.floor(at / periodMs) * periodMs - periodMs);
}

export async function insertRows(
  query: (text: string, params: unknown[]) => Promise<unknown>,
  batch: readonly Row[],
): Promise<void> {
  for (const r of batch) {
    await query("INSERT INTO sim_reports (hour, sim, metrics) VALUES ($1, $2, $3) ON CONFLICT (hour, sim) DO NOTHING", [
      r.hour,
      r.sim,
      JSON.stringify(r.metrics),
    ]);
  }
}

export class Reporter {
  private pending: Row[] = [];
  private readonly slo = new SloState();

  constructor(
    private readonly sims: readonly Sim[],
    private readonly write: (rows: readonly Row[]) => Promise<void>,
    private readonly periodMs = 3_600_000,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    const wait = this.periodMs - (this.now() % this.periodMs);
    setTimeout(() => {
      void this.report();
      setInterval(() => void this.report(), this.periodMs);
    }, wait);
  }

  async report(): Promise<void> {
    const fresh = rows(this.sims, windowStart(this.now() + 1_000, this.periodMs));
    const allRow = fresh.find((r) => r.sim === "all");
    const all = allRow?.metrics;
    if (all) {
      const c = all.counts;
      logger.info(
        `[sim] window: ${c.pingsSent ?? 0} pings, ${c.echoesBack ?? 0} echoed, ${c.lost ?? 0} lost, ` +
          `${c.corrupted ?? 0} corrupted, ${c.fromReal ?? 0} from real users, uptime ${all.uptimePct}%`,
      );
    }
    for (const r of fresh) logger.info(logLine(r));
    if (allRow) {
      // After the report lines, so a breach is read next to the numbers it is about.
      const { errors, infos } = this.slo.next(allRow.hour, allRow.metrics);
      for (const line of errors) logger.error(line);
      for (const line of infos) logger.info(line);
    }
    const batch = [...this.pending, ...fresh];
    try {
      await this.write(batch);
      this.pending = [];
    } catch (e) {
      this.pending = batch.slice(-MAX_PENDING_ROWS);
      logger.error(
        `[sim] could not write ${batch.length} report rows (kept for the next hour): ${(e as Error).message}`,
      );
    }
  }
}
