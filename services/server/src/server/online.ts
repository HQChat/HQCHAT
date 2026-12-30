/**
 * The public "people online" figure the site shows on its numbers page
 * (GET /usage/online, docs/runbooks/usage.md).
 *
 * The figure is an exact count, but not a live one: it changes once per
 * quarter hour, when it becomes the highest minute-sample of the quarter hour
 * before, so it does not move at the moment one particular person comes
 * online. It is kept in memory only.
 */

/** The length of one published window. */
export const WINDOW_MS = 15 * 60_000;

/**
 * What /usage/online answers. `online` is null until a whole window was
 * sampled; `count` is the most people online at once between `from` and `to`.
 * Version 1 carried a rounded range (`min`, `max`) in place of `count`.
 */
export interface OnlineFeed {
  version: 2;
  online: { count: number; from: string; to: string } | null;
}

export class OnlineWindow {
  private start: number | null = null;
  private highest = -1;
  private published: OnlineFeed["online"] = null;

  /** Adds one sample taken at `at` (ms since the epoch). */
  record(n: number, at: number): void {
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`online count ${n} is not a count`);
    const start = Math.floor(at / WINDOW_MS) * WINDOW_MS;
    if (this.start !== start) {
      // Only the window just before this one is published: after a gap in the
      // samples (the server was down, EMQX did not answer) the last figure is
      // stale and is withdrawn, not shown.
      this.published =
        this.start === start - WINDOW_MS && this.highest >= 0
          ? {
              count: this.highest,
              from: new Date(this.start).toISOString(),
              to: new Date(start).toISOString(),
            }
          : null;
      this.start = start;
      this.highest = -1;
    }
    this.highest = Math.max(this.highest, n);
  }

  /** The published figure, or null when there is none or it is over a window old at `now`. */
  feed(now: number): OnlineFeed {
    const fresh = this.published && now - Date.parse(this.published.to) < WINDOW_MS;
    return { version: 2, online: fresh ? this.published : null };
  }
}

/** The process's window, fed by the minute sampler (watch.ts). */
export const onlineWindow = new OnlineWindow();
