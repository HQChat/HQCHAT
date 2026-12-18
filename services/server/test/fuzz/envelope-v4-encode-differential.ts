/**
 * Differential fuzzing of the v3 ENCODERS: `encodeFrame` (TypeScript) against
 * the Rust core's frame encoder, from identical structs.
 *
 * WHY A THIRD HARNESS. The decode driver proved the two PARSERS agree on the
 * same bytes. It said nothing about the encoders, and the encoders did not
 * agree — given an identical struct they produced different frames on every
 * malformed input, because they fail in structurally different ways:
 *
 *   TypeScript  builds a fixed `Buffer.alloc` and `.copy()`s into it, so a short
 *               field silently leaves zeros and a long one is clipped.
 *   Swift       APPENDS variable-length `Data`, so a wrong-length field shifts
 *               every field after it and the frame comes out a different size.
 *   integers    `writeUInt32BE` throws where `UInt32(truncatingIfNeeded:)`
 *               silently wraps.
 *
 * That was the exact class v3 exists to remove, sitting in the half nobody had
 * pointed a fuzzer at. Both encoders now validate and refuse, and this is what
 * holds them to it.
 *
 * TWO ORACLES:
 *   A. The same structs are REFUSED. One accept set, or the seam's promise —
 *      that the version is only a spelling — is false.
 *   B. The accepted ones produce IDENTICAL BYTES.
 *
 * No mutation corpus: a generator is enough, because the interesting inputs are
 * structural (a wrong-width id, a counter past u32, a present-but-empty blob)
 * rather than byte-level.
 *
 * Run against the Rust core (the default; scripts/check.sh core does this):
 *   cd core && cargo build --release -p hqchat-verdict
 *   cd services/server && npx tsx test/fuzz/envelope-v4-encode-differential.ts --iterations 20000
 */

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { encodeFrame, type Frame } from "../reference/protocol/envelope";
import { peerIdOfRecordFields } from "../reference/protocol/identity";
import { type Oracle, oracle } from "./oracle";
import { makeRng, type Rng } from "./rng";

let ORACLE: Oracle;
const FINDINGS = path.join(__dirname, "findings");

/** How a struct crosses the process boundary: JSON, binary fields as hex. */
type Wire = Record<string, unknown>;

const EPOCH = 1_778_112_000;
const PK = crypto.randomBytes(7237);
const ROOT = crypto.randomBytes(32);
const SENDER = peerIdOfRecordFields(PK, ROOT, EPOCH);
const RECIPIENT = peerIdOfRecordFields(crypto.randomBytes(7237), crypto.randomBytes(32), EPOCH);

function goodMsg(): Wire {
  return {
    t: "msg",
    sender: SENDER,
    to: RECIPIENT,
    msgId: "01HQZX9K2M4N6P8R",
    cid: "0123456789abcdef0123456789abcdef",
    n: 7,
    pn: 3,
    payload: Buffer.from("ciphertext").toString("hex"),
  };
}

function goodInit(): Wire {
  return {
    ...goodMsg(),
    t: "init",
    rk: crypto.randomBytes(64).toString("hex"),
    senderPk: PK.toString("hex"),
    senderPrekeyRoot: ROOT.toString("hex"),
    senderEpoch: EPOCH,
    ctId: crypto.randomBytes(96).toString("hex"),
    ctMt: crypto.randomBytes(96).toString("hex"),
    mtIndex: 30,
  };
}

function goodStep(): Wire {
  return {
    ...goodMsg(),
    rk: crypto.randomBytes(64).toString("hex"),
    kemCt: crypto.randomBytes(96).toString("hex"),
  };
}

function goodReceipt(): Wire {
  return { ...goodStep(), t: "receipt" };
}

/** The values a caller can actually get wrong, and a few nobody should. */
const HEX_MUTATIONS = [
  "",
  "ab",
  "ab".repeat(16),
  "ab".repeat(64),
  "z".repeat(64),
  "AB".repeat(32),
  " ".repeat(64),
  "0".repeat(63),
  "0".repeat(65),
];
const COUNTERS = [-1, 0, 1, 1.5, 2 ** 31, 2 ** 32 - 1, 2 ** 32, 2 ** 53 - 1, -0];
/** Aligned, unaligned, negative, fractional, and aligned past 2^53. */
const EPOCHS = [EPOCH, EPOCH + 1, 0, -604_800, 604_800.5, 2 ** 53 - 1, 604_800 * 2 ** 40];
const MT_INDICES = [0, 30, 511, 512, 1000, ...COUNTERS];
const MSG_IDS = ["", "a", "a".repeat(128), "a".repeat(129), "é".repeat(64), "é".repeat(65), "🔒"];

function mutate(base: Wire, rng: Rng): Wire {
  const out = { ...base };
  const edits = 1 + rng.int(2);
  for (let i = 0; i < edits; i++) {
    switch (rng.int(9)) {
      case 0:
        out.sender = rng.pick(HEX_MUTATIONS);
        break;
      case 1:
        out.to = rng.pick(HEX_MUTATIONS);
        break;
      case 2:
        out.cid = rng.pick(HEX_MUTATIONS);
        break;
      case 3:
        out.n = rng.pick(COUNTERS);
        break;
      case 4:
        out.pn = rng.pick(COUNTERS);
        break;
      case 5:
        out.msgId = rng.pick(MSG_IDS);
        break;
      case 6: {
        // Present-but-empty, and absent, on every optional blob.
        const field = rng.pick(["rk", "kemCt", "ctId", "ctMt", "ctOt", "senderPk"]);
        if (rng.bool()) out[field] = "";
        else delete out[field];
        break;
      }
      case 7: {
        // The sender record and the period, on whatever frame this is.
        const choice = rng.int(4);
        if (choice === 0) out.senderEpoch = rng.pick(EPOCHS);
        else if (choice === 1) out.mtIndex = rng.pick(MT_INDICES);
        else if (choice === 2) out.senderPrekeyRoot = rng.pick(HEX_MUTATIONS);
        else delete out[rng.pick(["senderEpoch", "mtIndex", "senderPrekeyRoot"])];
        break;
      }
      default: {
        const choice = rng.int(3);
        if (choice === 0) out.otId = rng.pick(COUNTERS);
        else if (choice === 1) out.payload = "";
        else out.ctOt = crypto.randomBytes(32).toString("hex");
      }
    }
  }
  return out;
}

/** The struct as `encodeFrame` wants it. Anything unreadable stays unreadable — a
 *  refusal on both sides is the correct answer, not a repaired input. */
function toEnvelope(w: Wire): Frame {
  const bin = (k: string) => {
    const v = w[k];
    return typeof v === "string" ? Buffer.from(v, "hex") : undefined;
  };
  const env: Record<string, unknown> = {
    v: 4,
    t: w.t === "init" || w.t === "receipt" ? w.t : "msg",
    sender: typeof w.sender === "string" ? w.sender : "",
    to: typeof w.to === "string" ? w.to : "",
    msgId: typeof w.msgId === "string" ? w.msgId : "",
    cid: typeof w.cid === "string" ? w.cid : "",
    n: typeof w.n === "number" ? w.n : -1,
    pn: typeof w.pn === "number" ? w.pn : -1,
    payload: bin("payload") ?? Buffer.alloc(0),
  };
  for (const k of ["rk", "kemCt", "ctId", "ctMt", "ctOt", "senderPk", "senderPrekeyRoot"]) {
    const b = bin(k);
    if (b !== undefined) env[k] = b;
  }
  if (typeof w.senderEpoch === "number") env.senderEpoch = w.senderEpoch;
  if (typeof w.mtIndex === "number") env.mtIndex = w.mtIndex;
  if (typeof w.otId === "number") env.otId = w.otId;
  return env as unknown as Frame;
}

function tsVerdict(w: Wire): string {
  let frame: Buffer | null;
  try {
    frame = encodeFrame(toEnvelope(w));
  } catch (e) {
    // A throw is itself a divergence: the contract is refuse-or-encode.
    return `T encodeFrame threw: ${e instanceof Error ? e.message : String(e)}`;
  }
  return frame === null ? "R" : `A ${frame.toString("hex")}`;
}

function oracleVerdicts(batch: Wire[], batchFile: string): string[] {
  fs.writeFileSync(batchFile, batch.map((w) => JSON.stringify(w)).join("\n"));
  const out = execFileSync(ORACLE.command, [...ORACLE.args, batchFile], { maxBuffer: 1 << 28 }).toString("utf8");
  const lines = out.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function main() {
  const args = process.argv.slice(2);
  const num = (flag: string, fallback: number) => {
    const i = args.indexOf(flag);
    return i === -1 ? fallback : Number(args[i + 1]);
  };
  const iterations = num("--iterations", 20_000);
  const seed = num("--seed", 1);
  const batchSize = num("--batch", 2000);

  ORACLE = oracle("envelope-v4-encode");

  const rng = makeRng(seed);
  const bases = [goodMsg, goodStep, goodInit, goodReceipt];
  const batchFile = path.join(os.tmpdir(), `hqchat-v3-encode-fuzz-${process.pid}.jsonl`);
  let mismatches = 0;
  const started = Date.now();
  console.log(`iterations: ${iterations}  seed: ${seed}  batch: ${batchSize}`);

  for (let done = 0; done < iterations; done += batchSize) {
    const n = Math.min(batchSize, iterations - done);
    const batch: Wire[] = [];
    for (let i = 0; i < n; i++) {
      const base = rng.pick(bases)();
      // A tenth are left alone, so the harness also proves the two agree on
      // frames that SHOULD encode — an "everything refused" run would pass an
      // oracle that only checked disagreement.
      batch.push(rng.int(10) === 0 ? base : mutate(base, rng));
    }

    const ts = batch.map(tsVerdict);
    const theirs = oracleVerdicts(batch, batchFile);
    if (theirs.length !== batch.length) {
      console.error(`✗ the ${ORACLE.name} half returned ${theirs.length} verdicts for ${batch.length} structs`);
      process.exit(1);
    }
    for (let i = 0; i < batch.length; i++) {
      if (ts[i] === theirs[i] && ts[i]![0] !== "T") continue;
      mismatches++;
      fs.mkdirSync(FINDINGS, { recursive: true });
      const file = path.join(FINDINGS, `v3-encode-mismatch-${seed}-${done + i}.json`);
      fs.writeFileSync(file, JSON.stringify(batch[i], null, 2));
      if (mismatches <= 10) {
        console.log(`\n✗ MISMATCH at iteration ${done + i}`);
        console.log(`  ts:    ${ts[i]!.slice(0, 120)}`);
        console.log(`  ${ORACLE.name.padEnd(5)}: ${theirs[i]!.slice(0, 120)}`);
        console.log(`  input: ${file}`);
      }
    }
  }

  try {
    fs.unlinkSync(batchFile);
  } catch {
    /* the tmp file is not load-bearing */
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`done: ${iterations} structs in ${secs}s — ${mismatches} mismatch(es)`);
  process.exit(mismatches === 0 ? 0 : 1);
}

if (require.main === module) main();
