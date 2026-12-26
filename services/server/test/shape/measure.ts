/** Readings over a record: spans between marks, bytes by flow and direction, sends and their spacing. */

import type { Chunk, Dir, Event } from "./recorder";

/** A stretch of the recorder's clock, `from` included and `to` not. */
export interface Span {
  from: number;
  to: number;
}

/** Which chunks to count: a flow by name or pattern, a direction, or both. */
export interface Where {
  flow?: string | RegExp;
  dir?: Dir;
}

/** The step `label`: from its mark to the next mark, or to the end of the record for the last one. */
export function step(events: readonly Event[], label: string): Span {
  const marks = events.filter((e) => e.kind === "mark");
  const at = marks.findIndex((m) => m.label === label);
  if (at < 0) throw new Error(`the record has no step "${label}"`);
  return { from: marks[at]!.t, to: marks[at + 1]?.t ?? Number.POSITIVE_INFINITY };
}

/** The steps of a record, in order. */
export function steps(events: readonly Event[]): string[] {
  return events.filter((e) => e.kind === "mark").map((m) => m.label);
}

const matches = (flow: string, want: string | RegExp | undefined) =>
  want === undefined || (typeof want === "string" ? flow === want : want.test(flow));

/** The chunks inside `span` that match `where`. */
export function chunks(events: readonly Event[], span: Span, where: Where = {}): Chunk[] {
  return events.filter(
    (e): e is Chunk =>
      e.kind === "chunk" &&
      e.t >= span.from &&
      e.t < span.to &&
      matches(e.flow, where.flow) &&
      (where.dir === undefined || e.dir === where.dir),
  );
}

/** The bytes inside `span` that match `where`. */
export function bytes(events: readonly Event[], span: Span, where: Where = {}): number {
  return chunks(events, span, where).reduce((n, c) => n + c.bytes, 0);
}

/** One send: chunks less than a gap apart, as a viewer would group them. */
export interface Send {
  /** When its first chunk passed. */
  t: number;
  bytes: number;
}

/** Groups chunks into sends: a chunk `gapMs` or more after the one before starts a new send. */
export function sends(list: readonly Event[], gapMs: number): Send[] {
  const out: Send[] = [];
  let last = Number.NEGATIVE_INFINITY;
  for (const c of list) {
    if (c.kind !== "chunk") continue;
    const current = out.at(-1);
    if (current && c.t - last < gapMs) current.bytes += c.bytes;
    else out.push({ t: c.t, bytes: c.bytes });
    last = c.t;
  }
  return out;
}

/**
 * How far the gaps between `times` stray: (longest − shortest) / mean. Zero is
 * a metronome. Null when there are fewer than three gaps, too few to show a
 * habit either way.
 */
export function spread(times: readonly number[]): number | null {
  const gaps = times.slice(1).map((t, i) => t - times[i]!);
  if (gaps.length < 3) return null;
  const mean = gaps.reduce((n, g) => n + g, 0) / gaps.length;
  if (mean <= 0) return null;
  return (Math.max(...gaps) - Math.min(...gaps)) / mean;
}
