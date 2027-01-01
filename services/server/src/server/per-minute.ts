/**
 * Counts per key within the current minute, in memory. For work a caller can
 * cause faster than a database counter should be asked: the count is lost on
 * a restart and is this process's own, which is enough to cap a burst.
 */
export class PerMinute {
  private minute = 0;
  private readonly counts = new Map<string, number>();

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one more for `key`; false once the key is past its limit for this minute. */
  take(key: string): boolean {
    const minute = Math.floor(this.now() / 60_000);
    if (minute !== this.minute) {
      this.minute = minute;
      this.counts.clear();
    }
    const n = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, n);
    return n <= this.limit;
  }

  /** Whether the last `take` for `key` was its first refusal of the minute: the one worth a log line. */
  justPassed(key: string): boolean {
    return this.counts.get(key) === this.limit + 1;
  }
}
