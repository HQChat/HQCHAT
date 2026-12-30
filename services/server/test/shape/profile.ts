/**
 * The profile of hide mode, fitted from recordings of the app it imitates.
 *
 * A recording is a list of bursts: when each started, how long it lasted, the
 * bytes each way. The profile holds, for each kind of burst, the distribution
 * of those numbers as nine values at evenly spaced quantiles. The core draws
 * from them (`core/hqchat-engine/src/hide_profile.rs`) and holds every value
 * to bounds of its own, so nothing written here can make a phone flood.
 *
 *   tsx test/shape/profile.ts recording.txt [more.txt …] > profile.json
 *
 * Some values cannot be read off a recording of packets: how many requests a
 * burst is made of, how long a person stays after their last tap, how far
 * apart an idle app's fetches are, how much two people differ. Those are set
 * here, and the profile lists them under `set`.
 */

import * as fs from "node:fs";

/** Values per distribution: quantiles 0, 1/8, … 1. */
export const POINTS = 9;

export interface Burst {
  /** Milliseconds from the start of the recording. */
  start: number;
  /** Milliseconds from its first packet to its last. */
  lasts: number;
  /** Bytes from the client. */
  up: number;
  /** Bytes to the client. */
  down: number;
}

export type KindName = "open" | "scroll" | "fetch" | "post";

export interface Kind {
  requests: number[];
  up: number[];
  down: number[];
  lasts: number[];
}

export interface Profile {
  v: 1;
  /** Milliseconds within which a message leaves. */
  deadline: number;
  open: Kind;
  scroll: Kind;
  fetch: Kind;
  post: Kind;
  /** Milliseconds between two bursts of a person who is there. */
  pause: number[];
  /** Milliseconds between two fetches of an app nobody touches. */
  rest: number[];
  /** Milliseconds before the burst that carries what the last one could not. */
  more: number[];
  /** Milliseconds a person stays after the last thing they did. */
  dwell: number[];
  /** Per cent: how fast this session's person is. */
  pace: number[];
  /** Per cent: how heavy this session's feed is. */
  weight: number[];
  /** How many bursts of each kind the recordings held. */
  basis: Record<KindName, number> & { recordings: number };
  /** The values no recording gives. */
  set: string[];
  /** What the fit had to assume. */
  notes: string[];
}

/** A burst this small is a stray packet, not something the person did. */
const NOISE_BYTES = 1024;
/** A burst that sends this much is a page being opened. */
const OPEN_UP_BYTES = 64 * 1024;
/** A burst that brings less than this is a fetch behind the person's back. */
const FETCH_DOWN_BYTES = 64 * 1024;
/** A kind seen fewer times than this is spread around what was seen. */
const THIN = 4;
const SPREAD = [0.7, 1.3];
/** What one request brings at most, to say how many requests a burst is. */
const PIECE_BYTES = 192 * 1024;

/** The bursts of a recording's table: lines of start s, duration s, up B, down B. */
export function parseBursts(text: string): Burst[] {
  const out: Burst[] = [];
  for (const line of text.split("\n")) {
    const n = line.trim().split(/\s+/).map(Number);
    if (n.length < 4 || n.slice(0, 4).some((x) => !Number.isFinite(x) || x < 0)) continue;
    out.push({ start: Math.round(n[0]! * 1000), lasts: Math.round(n[1]! * 1000), up: n[2]!, down: n[3]! });
  }
  return out;
}

/** What kind of burst this is, or null for noise. */
export function kindOf(b: Burst): KindName | null {
  if (b.up + b.down < NOISE_BYTES) return null;
  if (b.up > b.down) return "post";
  if (b.up >= OPEN_UP_BYTES) return "open";
  if (b.down < FETCH_DOWN_BYTES) return "fetch";
  return "scroll";
}

/** The values at evenly spaced quantiles of `values`, rounded. */
export function quantiles(values: readonly number[]): number[] {
  if (values.length === 0) throw new Error("no values to take quantiles of");
  const sorted = [...values].sort((a, b) => a - b);
  return Array.from({ length: POINTS }, (_, i) => {
    const at = (i * (sorted.length - 1)) / (POINTS - 1);
    const low = sorted[Math.floor(at)]!;
    const high = sorted[Math.ceil(at)]!;
    return Math.round(low + (high - low) * (at - Math.floor(at)));
  });
}

/** Evenly spaced values from `low` to `high`. */
export function spanned(low: number, high: number): number[] {
  return Array.from({ length: POINTS }, (_, i) => Math.round(low + ((high - low) * i) / (POINTS - 1)));
}

/** Too few values to stand for a distribution are spread around themselves. */
function widened(values: readonly number[]): number[] {
  if (values.length >= THIN) return [...values];
  return values.flatMap((v) => [v, ...SPREAD.map((s) => v * s)]);
}

function kindFrom(bursts: readonly Burst[]): Kind {
  const down = quantiles(widened(bursts.map((b) => b.down)));
  return {
    requests: down.map((d) => Math.ceil(d / PIECE_BYTES) + 1),
    up: quantiles(widened(bursts.map((b) => b.up))),
    down,
    lasts: quantiles(widened(bursts.map((b) => b.lasts))),
  };
}

/** The profile of these recordings. */
export function fit(recordings: readonly (readonly Burst[])[]): Profile {
  const by: Record<KindName, Burst[]> = { open: [], scroll: [], fetch: [], post: [] };
  const pauses: number[] = [];
  for (const recording of recordings) {
    const real = recording.filter((b) => kindOf(b) !== null);
    for (const b of real) by[kindOf(b)!].push(b);
    for (let i = 1; i < real.length; i++) {
      const before = real[i - 1]!;
      pauses.push(Math.max(0, real[i]!.start - before.start - before.lasts));
    }
  }
  const notes: string[] = [];
  const need = (name: KindName, instead: KindName): Burst[] => {
    if (by[name].length > 0) return by[name];
    notes.push(`no ${name} was recorded: ${name} is ${instead}`);
    return by[instead];
  };
  for (const name of ["open", "scroll"] as const) {
    if (by[name].length === 0) throw new Error(`the recordings hold no ${name} burst`);
  }
  if (pauses.length === 0) throw new Error("the recordings hold no pause");
  for (const name of ["open", "scroll", "fetch", "post"] as const) {
    if (by[name].length > 0 && by[name].length < THIN) {
      notes.push(`${name} was recorded ${by[name].length} time(s): spread by ±30%`);
    }
  }
  return {
    v: 1,
    deadline: 3000,
    open: kindFrom(by.open),
    scroll: kindFrom(by.scroll),
    fetch: kindFrom(need("fetch", "scroll")),
    post: kindFrom(need("post", "open")),
    pause: quantiles(pauses),
    rest: spanned(8_000, 25_000),
    more: spanned(150, 900),
    dwell: spanned(20_000, 90_000),
    pace: spanned(70, 140),
    weight: spanned(75, 130),
    basis: {
      recordings: recordings.length,
      open: by.open.length,
      scroll: by.scroll.length,
      fetch: by.fetch.length,
      post: by.post.length,
    },
    set: ["deadline", "requests", "rest", "more", "dwell", "pace", "weight"],
    notes,
  };
}

/** The profile as the file that is kept: one distribution to a line. */
export function render(profile: Profile): string {
  const body = JSON.stringify(profile, null, 2).replace(/\[\n\s+([\s\S]*?)\n\s+\]/g, (_, inner: string) =>
    /[{[]/.test(inner) ? `[\n${inner}\n]` : `[${inner.replace(/\s*\n\s*/g, " ")}]`,
  );
  return `${body}\n`;
}

if (require.main === module) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    process.stderr.write("usage: tsx test/shape/profile.ts recording.txt [more.txt …] > profile.json\n");
    process.exitCode = 2;
  } else {
    process.stdout.write(render(fit(files.map((f) => parseBursts(fs.readFileSync(f, "utf8"))))));
  }
}
