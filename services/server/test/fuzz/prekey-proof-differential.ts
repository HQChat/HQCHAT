/**
 * Differential fuzzing: the reference `verify` (prekey-schedule.ts) against the
 * Rust core's `prekey_schedule::verify`, on identical prekey proofs.
 *
 * An initiator refuses a bundle whose prekey does not verify under the root
 * its friend's id commits to, and the server refuses such an upload. If the
 * two implementations disagree, one side accepts a substituted prekey the
 * other refuses, or a client's own upload is turned away.
 *
 * Inputs are valid proofs (the known-answer vector's leaf 5 and a synthetic
 * tree) with one mutation each: a flipped bit in the key, a sibling or the
 * root, a shifted or out-of-range index, a truncated or extended field, a
 * missing or extra sibling, or swapped siblings.
 *
 *   cd core && cargo build --release -p hqchat-verdict
 *   cd services/server && npx tsx test/fuzz/prekey-proof-differential.ts --iterations 20000
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HqcWrapper } from "../reference/protocol/hqc";
import { chainKey, chainStep, leaf, path as pathOf, root, tree, verify } from "../reference/protocol/prekey-schedule";
import { type Oracle, oracle } from "./oracle";

const BATCH = 1000;
const FINDINGS = path.join(__dirname, "findings");

interface Proof {
  index: number;
  prekey: Buffer;
  path: Buffer[];
  root: Buffer;
}

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const int = (r: Rng, n: number) => Math.floor(r() * n);
const bytes = (r: Rng, n: number) => Buffer.from(Array.from({ length: n }, () => int(r, 256)));

function flip(b: Buffer, r: Rng): Buffer {
  const out = Buffer.from(b);
  if (out.length === 0) return out;
  const at = int(r, out.length);
  out.writeUInt8(out.readUInt8(at) ^ (1 << int(r, 8)), at);
  return out;
}

/** Valid proofs: leaf 5 of the shared vector, and several leaves of a synthetic tree. */
function seeds(): Proof[] {
  const s = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "helpers", "prekey-schedule-vectors.json"), "utf8"),
  ).schedule;
  let c: Buffer = Buffer.from(s.c0, "hex");
  for (let i = 0; i < 5; i++) c = chainStep(c);
  const out: Proof[] = [
    {
      index: 5,
      prekey: HqcWrapper.keypairFromSeed(chainKey(c)).pk,
      path: s.path5.map((h: string) => Buffer.from(h, "hex")),
      root: Buffer.from(s.root, "hex"),
    },
  ];
  const keys = Array.from({ length: 512 }, (_, i) => {
    const pk = Buffer.alloc(7237);
    pk.writeUInt32BE(i);
    return pk;
  });
  const levels = tree(
    keys.map((k, i) => {
      const l = leaf(i, k);
      if (!l) throw new Error("synthetic leaf");
      return l;
    }),
  );
  for (const i of [0, 1, 2, 255, 256, 510, 511]) {
    const prekey = keys[i];
    if (prekey) out.push({ index: i, prekey, path: pathOf(levels, i), root: root(levels) });
  }
  return out;
}

function mutate(p: Proof, r: Rng): Proof {
  const q: Proof = { index: p.index, prekey: p.prekey, path: [...p.path], root: p.root };
  const d = int(r, q.path.length || 1);
  switch (int(r, 12)) {
    case 0:
      return q;
    case 1:
      q.prekey = flip(q.prekey, r);
      break;
    case 2:
      q.path[d] = flip(q.path[d] ?? Buffer.alloc(32), r);
      break;
    case 3:
      q.root = flip(q.root, r);
      break;
    case 4:
      q.index = p.index ^ (1 << int(r, 10));
      break;
    case 5:
      q.index = [-1, 512, 513, 2 ** 31, 2 ** 32, 2 ** 32 + 5][int(r, 6)] ?? -1;
      break;
    case 6:
      q.prekey = q.prekey.subarray(0, int(r, q.prekey.length));
      break;
    case 7:
      q.prekey = Buffer.concat([q.prekey, bytes(r, 1 + int(r, 4))]);
      break;
    case 8:
      q.path.splice(d, 1);
      break;
    case 9:
      q.path.splice(d, 0, bytes(r, 32));
      break;
    case 10:
      q.path[d] = (q.path[d] ?? Buffer.alloc(32)).subarray(0, int(r, 32));
      break;
    default: {
      const e = int(r, q.path.length || 1);
      const a = q.path[d];
      const b = q.path[e];
      if (a && b) {
        q.path[d] = b;
        q.path[e] = a;
      }
    }
  }
  return q;
}

function oracleVerdicts(o: Oracle, lines: string[]): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prekey-proof-"));
  const batch = path.join(dir, "batch.jsonl");
  fs.writeFileSync(batch, `${lines.join("\n")}\n`);
  try {
    const out = execFileSync(o.command, [...o.args, batch], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return out.split("\n").filter((l) => l.length > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  const arg = (name: string, fallback: number) => {
    const i = args.indexOf(name);
    return i >= 0 ? Number(args[i + 1]) : fallback;
  };
  const iterations = arg("--iterations", 20000);
  const seed = arg("--seed", 1);
  const o = oracle("prekey-proof");
  const r = rng(seed);
  const pool = seeds();
  let done = 0;
  let mismatches = 0;
  let accepted = 0;

  while (done < iterations) {
    const n = Math.min(BATCH, iterations - done);
    const inputs = Array.from({ length: n }, () => mutate(pool[int(r, pool.length)] ?? pool[0]!, r));
    const lines = inputs.map((q) =>
      JSON.stringify({
        index: q.index,
        prekey: q.prekey.toString("base64"),
        path: q.path.map((s) => s.toString("base64")),
        root: q.root.toString("base64"),
      }),
    );
    const theirs = oracleVerdicts(o, lines);
    if (theirs.length !== n) {
      console.error(`❌ ${o.name} returned ${theirs.length} verdicts for ${n} inputs`);
      process.exit(2);
    }
    inputs.forEach((q, i) => {
      const ts = verify(q.index, q.prekey, q.path, q.root) ? "T" : "R";
      if (ts === "T") accepted++;
      if (ts === theirs[i]) return;
      mismatches++;
      fs.mkdirSync(FINDINGS, { recursive: true });
      const file = path.join(FINDINGS, `prekey-proof-${seed}-${done + i}.json`);
      fs.writeFileSync(file, JSON.stringify({ seed, input: lines[i], oracle: theirs[i], ts }, null, 2));
      console.error(`── MISMATCH: ${o.name} ${theirs[i]}, ts ${ts}, saved ${path.relative(process.cwd(), file)}`);
    });
    if (mismatches >= 10) {
      console.error("stopping after 10 mismatches — fix these first");
      process.exit(1);
    }
    done += n;
  }

  if (accepted === 0) {
    console.error("❌ no input verified: the seeds are broken, so the refusals prove nothing");
    process.exit(1);
  }
  if (mismatches === 0) {
    console.log(`✅ ${iterations} proofs (${accepted} valid), no divergence`);
    process.exit(0);
  }
  console.error(`❌ ${mismatches} divergence(s)`);
  process.exit(1);
}

main();
