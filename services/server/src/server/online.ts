/**
 * The public "people online" figure the site's front page shows
 * (GET /usage/online, docs/runbooks/usage.md).
 *
 * An exact live count would say when one particular person comes online while
 * the user base is small. So the figure is coarse in two ways: it is a range,
 * never a number (under 10 is one range), and it changes once per quarter
 * hour, when it becomes the highest minute-sample of the quarter hour before.
 * It is kept in memory only.
 */

/** The length of one published window. */
export const WINDOW_MS = 15 * 60_000;

export interface OnlineRange {
  /** The fewest people the range holds. */
  min: number;
  /** The most people the range holds. */
  max: number;
}

/** What /usage/online answers. `online` is null until a whole window was sampled. */
export interface OnlineFeed {
  version: 1;
  online: (OnlineRange & { from: string; to: string }) | null;
}

/** The range `n` falls in: 0–9, then tens to 99, fifties to 999, hundreds beyond. */
export function onlineRange(n: number): OnlineRange {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`online count ${n} is not a count`);
  if (n < 10) return { min: 0, max: 9 };
  const step = n < 100 ? 10 : n < 1000 ? 50 : 100;
  const min = Math.floor(n / step) * step;
  return { min, max: min + step - 1 };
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
              ...onlineRange(this.highest),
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
    return { version: 1, online: fresh ? this.published : null };
  }
}

/** The process's window, fed by the minute sampler (watch.ts). */
export const onlineWindow = new OnlineWindow();
