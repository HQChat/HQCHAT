import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@hqchat/common/logger";

/**
 * How many AI replies the bot gives. Every new account is befriended to the
 * bot, so accounts are free to make: the per-peer limits keep one person from
 * spending the budget, and the global one bounds the bill however many
 * accounts ask.
 */
export interface QuotaLimits {
  perMinute: number;
  perDay: number;
  globalPerDay: number;
}

export type QuotaRefusal = "minute" | "day" | "global";

interface Counts {
  /** UTC day the counts are for, YYYY-MM-DD. */
  day: string;
  global: number;
  peers: Record<string, number>;
}

const MINUTE_MS = 60_000;

/**
 * Daily counts persist to `file` (ids and numbers, no text), so a restart does
 * not hand out a second day's budget. The file is replaced whole, through a
 * temporary file beside it, so a write that stops half way leaves the counts
 * it had; one that cannot be used is an empty day, which `warn` is told once.
 * The per-minute window is kept in memory, for the peers of the last minute.
 */
export class Quota {
  private counts: Counts;
  private readonly recent = new Map<string, number[]>();
  private readonly tmp: string;

  constructor(
    private readonly file: string,
    private readonly limits: QuotaLimits,
    warn: (message: string) => void = (message) => logger.warn(message),
  ) {
    this.tmp = path.join(path.dirname(file), `.${path.basename(file)}.tmp`);
    this.counts = read(file, warn);
  }

  /** Counts one reply for `peer`, or says which limit refuses it (and counts nothing). */
  take(peer: string, now: number): QuotaRefusal | null {
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.counts.day !== day) this.counts = empty(day);
    this.forgetQuiet(now);
    const recent = this.recent.get(peer) ?? [];
    if (this.counts.global >= this.limits.globalPerDay) return "global";
    if ((this.counts.peers[peer] ?? 0) >= this.limits.perDay) return "day";
    if (recent.length >= this.limits.perMinute) return "minute";
    recent.push(now);
    this.recent.set(peer, recent);
    this.counts.global += 1;
    this.counts.peers[peer] = (this.counts.peers[peer] ?? 0) + 1;
    this.write();
    return null;
  }

  /** How many peers the per-minute window holds. */
  get watched(): number {
    return this.recent.size;
  }

  /** Drops the replies older than a minute, and the peers left with none. */
  private forgetQuiet(now: number): void {
    for (const [peer, times] of this.recent) {
      const kept = times.filter((t) => now - t < MINUTE_MS);
      if (kept.length) this.recent.set(peer, kept);
      else this.recent.delete(peer);
    }
  }

  /** Writes the counts beside the file, flushed, then renames them over it. */
  private write(): void {
    const fd = fs.openSync(this.tmp, "w", 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(this.counts));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(this.tmp, this.file);
    } catch (e) {
      fs.rmSync(this.tmp, { force: true });
      throw e;
    }
  }

  /** What `peer` has left today. */
  left(peer: string, now: number): number {
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.counts.day !== day) return this.limits.perDay;
    return Math.max(0, this.limits.perDay - (this.counts.peers[peer] ?? 0));
  }
}

function empty(day: string): Counts {
  return { day, global: 0, peers: {} };
}

/** The counts in `file`; an empty day when there is no file, or none that can be used. */
function read(file: string, warn: (message: string) => void): Counts {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "error";
    if (code !== "ENOENT") warn(`[bot] the quota file could not be read (${code}): today's counts start empty`);
    return empty("");
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isCounts(parsed)) return parsed;
  } catch {
    // Not JSON: as for JSON of another shape, below.
  }
  warn("[bot] the quota file does not hold counts: today's counts start empty");
  return empty("");
}

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function isCounts(value: unknown): value is Counts {
  if (typeof value !== "object" || value === null) return false;
  const { day, global, peers } = value as Record<string, unknown>;
  if (typeof day !== "string" || !isCount(global)) return false;
  if (typeof peers !== "object" || peers === null || Array.isArray(peers)) return false;
  return Object.values(peers).every(isCount);
}
