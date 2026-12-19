// The protocol v3 prekey schedule reference: the committed vector, and the
// refusals and period rules the Rust core must match.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  chainKey,
  chainStep,
  epochIsAligned,
  graceEnd,
  initExpired,
  leaf,
  live,
  node,
  PREKEY_PERIOD_SECONDS,
  PREKEY_SKEW_SECONDS,
  period,
  start,
  tree,
  verify,
} from "../reference/protocol/prekey-schedule";

const vectors = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "helpers", "prekey-schedule-vectors.json"), "utf8"),
);
const s = vectors.schedule;
const b = (h: string): Buffer => Buffer.from(h, "hex");

function at<T>(xs: readonly T[] | undefined, i: number): T {
  const x = xs?.[i];
  if (x === undefined) throw new Error(`no element ${i}`);
  return x;
}

function syntheticKey(i: number): Buffer {
  const pk = Buffer.alloc(7237);
  pk.writeUInt32BE(i);
  return pk;
}

test("the chain steps as the vector says", () => {
  assert.equal(chainKey(b(s.c0)).toString("hex"), s.k0);
  assert.equal(chainStep(b(s.c0)).toString("hex"), s.c1);
});

test("the vector's path climbs from leaf 5 to its root", () => {
  let h = b(s.leaves["5"]);
  s.path5.forEach((sib: string, d: number) => {
    h = ((5 >> d) & 1) === 0 ? node(h, b(sib)) : node(b(sib), h);
  });
  assert.equal(h.toString("hex"), s.root);
});

test("a tampered sibling, a shifted index, another key or a bad length is refused", () => {
  const leaves = Array.from({ length: 512 }, (_, i) => {
    const l = leaf(i, syntheticKey(i));
    if (!l) throw new Error(`no leaf ${i}`);
    return l;
  });
  const levels = tree(leaves);
  const r = at(at(levels, 9), 0);
  const p = Array.from({ length: 9 }, (_, d) => at(at(levels, d), (5 >> d) ^ 1));
  assert.ok(verify(5, syntheticKey(5), p, r));
  for (let d = 0; d < 9; d++) {
    const bad = p.map((x) => Buffer.from(x));
    const sib = at(bad, d);
    sib.writeUInt8(sib.readUInt8(0) ^ 1, 0);
    assert.equal(verify(5, syntheticKey(5), bad, r), false, `sibling ${d}`);
  }
  assert.equal(verify(4, syntheticKey(5), p, r), false);
  assert.equal(verify(5, syntheticKey(6), p, r), false);
  assert.equal(verify(512, syntheticKey(5), p, r), false);
  assert.equal(verify(5, syntheticKey(5).subarray(1), p, r), false);
  assert.equal(verify(5, syntheticKey(5), p.slice(1), r), false);
});

test("periods, liveness and the rebuild deadline match the core", () => {
  const epoch = s.epoch;
  assert.ok(epochIsAligned(epoch));
  assert.equal(epochIsAligned(epoch + 1), false);
  assert.equal(period(epoch, epoch - 1), null);
  assert.equal(period(epoch, epoch + PREKEY_PERIOD_SECONDS), 1);
  const s1 = start(epoch, 1);
  const s2 = start(epoch, 2);
  assert.equal(live(epoch, 1, s1 - PREKEY_SKEW_SECONDS - 1), false);
  assert.ok(live(epoch, 1, s1 - PREKEY_SKEW_SECONDS));
  assert.ok(live(epoch, 1, s2 + PREKEY_SKEW_SECONDS - 1));
  assert.equal(live(epoch, 1, s2 + PREKEY_SKEW_SECONDS), false);
  assert.equal(live(epoch, 512, start(epoch, 512)), false);
  const end = graceEnd(epoch, 0);
  assert.equal(initExpired(epoch, 0, end - PREKEY_SKEW_SECONDS - 1), false);
  assert.ok(initExpired(epoch, 0, end - PREKEY_SKEW_SECONDS));
});
