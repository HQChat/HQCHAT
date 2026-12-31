/**
 * The pass mark of hide mode: a small classifier, given what a viewer of the
 * network sees of a session (when each request left, how large it was, how
 * large its answer was), tries to tell two kinds of session apart. Where it
 * cannot do better than a coin, the difference between the two is not on the
 * wire.
 *
 * Sessions are made on paper by the apps' own sending rule (`shapeSimulate`
 * in the core's addon): thousands of them, with no waiting for a person's
 * pauses. The classifier is a logistic regression over a session's summary
 * numbers and their squares. It is small on purpose: it is a floor, not a
 * proof. What it does tell apart is plainly visible; what it does not may
 * still be visible to something better.
 */

import type { Burst } from "./profile";

/** One request, as the wire shows it. */
export interface Shot {
  /** Milliseconds from the session's first request. */
  at: number;
  /** Bytes sent. */
  up: number;
  /** Bytes that came back. */
  down: number;
}

/** A generator that gives the same numbers for the same seed (mulberry32), in [0, 1). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The gap that separates two bursts in a recording, as the reference was cut. */
export const BURST_GAP_MS = 1000;

/** A session's requests cut into bursts as a recording is: a new one after a quiet second. */
export function burstsOf(shots: readonly Shot[], gapMs = BURST_GAP_MS): Burst[] {
  const bursts: Burst[] = [];
  let last = Number.NEGATIVE_INFINITY;
  for (const shot of shots) {
    const open = bursts.at(-1);
    if (open && shot.at - last <= gapMs) {
      open.up += shot.up;
      open.down += shot.down;
      open.lasts = shot.at - open.start;
    } else {
      bursts.push({ start: shot.at, lasts: 0, up: shot.up, down: shot.down });
    }
    last = shot.at;
  }
  return bursts;
}

const log = (n: number) => Math.log10(1 + n);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const mean = (values: number[]) => (values.length ? sum(values) / values.length : 0);
const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
const at = (values: number[], q: number) => sorted(values)[Math.floor(q * (values.length - 1))] ?? 0;

/** A burst that sends this much is a page that opens or a post, not a scroll. */
const PAGE_UP_BYTES = 64 * 1024;

/** What a viewer can sum up of one session: counts, sizes and gaps. */
export function sessionFeatures(shots: readonly Shot[]): number[] {
  const bursts = burstsOf(shots);
  const ups = bursts.map((b) => b.up);
  const downs = bursts.map((b) => b.down);
  const gaps = bursts.slice(1).map((b, i) => b.start - ((bursts[i]?.start ?? 0) + (bursts[i]?.lasts ?? 0)));
  return [
    shots.length,
    bursts.length,
    log(sum(ups)),
    log(sum(downs)),
    log(mean(ups)),
    log(at(ups, 1)),
    log(at(ups, 0.5)),
    log(mean(downs)),
    log(at(downs, 1)),
    log(at(downs, 0.5)),
    bursts.filter((b) => b.up >= PAGE_UP_BYTES).length,
    log(at(gaps, 0)),
    log(at(gaps, 0.5)),
    log(at(gaps, 1)),
    gaps.filter((g) => g < 3000).length,
    mean(bursts.map((b) => b.lasts)),
    log(mean(shots.map((s) => s.up))),
    log(
      at(
        shots.map((s) => s.up),
        1,
      ),
    ),
  ];
}

/** What a viewer can measure of one burst. */
export function burstFeatures(burst: Burst): number[] {
  return [log(burst.up), log(burst.down), burst.lasts / 1000];
}

export interface Model {
  /** Each feature's mean and spread in the training set. */
  scale: { mean: number; spread: number }[];
  weights: number[];
  bias: number;
}

/** A sample with each feature's square beside it, so a difference in spread shows as one in level. */
function widened(sample: readonly number[], scale: Model["scale"]): number[] {
  const z = sample.map((v, i) => (v - (scale[i]?.mean ?? 0)) / (scale[i]?.spread || 1));
  return [...z, ...z.map((v) => v * v - 1)];
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** Fits a logistic regression: `labels` are 0 or 1. Plain gradient descent, a little weight decay. */
export function train(samples: readonly number[][], labels: readonly number[], rounds = 300): Model {
  const width = samples[0]?.length ?? 0;
  const scale = Array.from({ length: width }, (_, i) => {
    const column = samples.map((s) => s[i] ?? 0);
    const m = mean(column);
    return { mean: m, spread: Math.sqrt(mean(column.map((v) => (v - m) ** 2))) };
  });
  const rows = samples.map((s) => widened(s, scale));
  const weights = new Array<number>(width * 2).fill(0);
  let bias = 0;
  const rate = 0.1;
  const decay = 0.001;
  for (let round = 0; round < rounds; round++) {
    const slope = new Array<number>(weights.length).fill(0);
    let lean = 0;
    rows.forEach((row, n) => {
      const miss = sigmoid(bias + sum(row.map((v, i) => v * (weights[i] ?? 0)))) - (labels[n] ?? 0);
      lean += miss;
      row.forEach((v, i) => {
        slope[i] = (slope[i] ?? 0) + miss * v;
      });
    });
    for (let i = 0; i < weights.length; i++) {
      weights[i] = (weights[i] ?? 0) - rate * ((slope[i] ?? 0) / rows.length + decay * (weights[i] ?? 0));
    }
    bias -= (rate * lean) / rows.length;
  }
  return { scale, weights, bias };
}

/** Which of the two the model takes `sample` for. */
export function guess(model: Model, sample: readonly number[]): 0 | 1 {
  const row = widened(sample, model.scale);
  return model.bias + sum(row.map((v, i) => v * (model.weights[i] ?? 0))) >= 0 ? 1 : 0;
}

/**
 * How well the two kinds are told apart: the share of right guesses on the
 * half of each the classifier was not trained on. 0.5 is a coin.
 */
export function told(a: readonly number[][], b: readonly number[][]): number {
  const half = Math.floor(Math.min(a.length, b.length) / 2);
  const model = train(
    [...a.slice(0, half), ...b.slice(0, half)],
    [...new Array<number>(half).fill(0), ...new Array<number>(half).fill(1)],
  );
  const unseen: [readonly number[], number][] = [
    ...a.slice(half, half * 2).map((s): [readonly number[], number] => [s, 0]),
    ...b.slice(half, half * 2).map((s): [readonly number[], number] => [s, 1]),
  ];
  return unseen.filter(([sample, label]) => guess(model, sample) === label).length / unseen.length;
}

/**
 * The same for a kind with very few samples: each sample of `few` in turn is
 * left out with one of `many`, the classifier is trained on the others and
 * guesses the two. `rounds` times, each with other samples of `many`.
 */
export function toldLeavingOneOut(
  few: readonly number[][],
  many: readonly number[][],
  rounds: number,
  random: () => number,
): number {
  let right = 0;
  let asked = 0;
  for (let round = 0; round < rounds; round++) {
    const drawn = few.map(() => many[Math.floor(random() * many.length)] ?? []);
    for (let out = 0; out < few.length; out++) {
      const keep = <T>(list: readonly T[]) => list.filter((_, i) => i !== out);
      const model = train(
        [...keep(few), ...keep(drawn)],
        [...new Array<number>(few.length - 1).fill(0), ...new Array<number>(few.length - 1).fill(1)],
      );
      right += guess(model, few[out] ?? []) === 0 ? 1 : 0;
      right += guess(model, drawn[out] ?? []) === 1 ? 1 : 0;
      asked += 2;
    }
  }
  return right / asked;
}
