/**
 * Differential fuzzing for message bodies: the reference (`body.ts`,
 * `group.ts`, `media-pointer.ts`) against the Rust core, on identical input.
 *
 * A body is read after its frame authenticated, so a disagreement here is
 * not a dropped frame but two clients that hold different beliefs about the
 * same message. For a group roster that is a disagreement about who is in
 * the group.
 *
 * THREE MODES:
 *
 *   decode  Bytes in. Both must give the same verdict and, when they accept,
 *           the same fields; and what either accepts must encode back to the
 *           bytes it came from. Inputs are the bodies of
 *           group-body-vectors.json and plain text, media and open bodies,
 *           mutated; and rosters built field by field, most of them breaking
 *           one rule, under the hash their bytes really have, so that a
 *           roster is refused for its rule and not for its hash.
 *
 *   encode  Typed group bodies in, most of them breaking one rule. Both
 *           encoders must refuse the same ones and write the same bytes for
 *           the rest.
 *
 *   hash    Rosters in. Both must give the same hash, or both none.
 *
 *   cd core && cargo build --release -p hqchat-verdict
 *   cd services/server && npx tsx test/fuzz/body-differential.ts --mode decode --iterations 50000
 */

import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Body, decodeBody, encodeBody } from "../reference/protocol/body";
import {
  GROUP_ROSTER_LABEL,
  type GroupBody,
  type GroupContent,
  type Roster,
  rosterHash,
} from "../reference/protocol/group";
import { decodeMediaPointer, type MediaPointer } from "../reference/protocol/media-pointer";
import { u16, u32, utf8 } from "../reference/protocol/wire";
import { type Oracle, oracle } from "./oracle";
import { makeRng, type Rng } from "./rng";

const VECTORS = path.join(__dirname, "..", "helpers", "group-body-vectors.json");
const FINDINGS = path.join(__dirname, "findings");
const BATCH = 1000;
/** `0xFF 3`, then gid, version and hash: where a group body's count starts. */
const SEQ_AT = 2 + 32 + 4 + 32;
const KIND_AT = SEQ_AT + 4;
const CONTENT_AT = KIND_AT + 1;

const sha = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");
const randomBytes = (rng: Rng, n: number) => Buffer.from(Array.from({ length: n }, () => rng.int(256)));

// ── what was read, in the words hqchat-verdict uses ─────────────────────────

function describeText(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  return `text ${sha(bytes)} ${bytes.length}`;
}

function describePointer(p: MediaPointer): string {
  const fixed = sha(Buffer.concat([p.blobId, p.secret, p.hash, p.deleteToken]));
  return (
    `media ${p.kind} ${fixed} ${p.blobLen} ${p.segments} ${p.width} ${p.height} ${p.durationMs} ` +
    `${sha(p.preview)} ${p.preview.length} ${sha(Buffer.from(p.name, "utf8"))}`
  );
}

function describeRoster(gid: Buffer, version: number, r: Roster): string {
  const name = Buffer.from(r.name, "utf8");
  const hash = rosterHash(gid, version, r)?.toString("hex") ?? "none";
  return (
    `roster ${r.admin} ${r.members.length} ${sha(r.members.join(","))} ${sha(name)} ${name.length} ` +
    `${r.prevHash.toString("hex")} ${hash}`
  );
}

function describeContent(g: GroupBody): string {
  const c = g.content;
  if (c.kind === "leave") return "leave";
  if (c.kind === "roster") return describeRoster(g.gid, g.version, c.roster);
  return c.message.type === "text" ? describeText(c.message.text) : describePointer(c.message.pointer);
}

function describeBody(b: Body): string {
  switch (b.type) {
    case "text":
      return describeText(b.text);
    case "media":
      return describePointer(b.pointer);
    case "open":
      return "open";
    case "unsupported":
      return `unsupported ${b.kind} ${sha(b.bytes)} ${b.bytes.length}`;
    case "group": {
      const g = b.group;
      return `group ${g.gid.toString("hex")} ${g.version} ${g.rosterHash.toString("hex")} ${g.seq} ${describeContent(g)}`;
    }
  }
}

/** The reference's verdict on `bytes`, in the oracle's line format. */
function decodeVerdict(bytes: Buffer): string {
  const body = decodeBody(bytes);
  if (!body) return "R";
  const again = encodeBody(body);
  return again?.equals(bytes) ? `A ${describeBody(body)}` : "F";
}

// ── decode: seeds and mutations ─────────────────────────────────────────────

interface Seeds {
  bodies: Buffer[];
  pointer: Buffer;
  ids: string[];
}

function seeds(): Seeds {
  const v = JSON.parse(fs.readFileSync(VECTORS, "utf8"));
  const hexes = (list: Array<{ hex: string }>) => list.map((c) => Buffer.from(c.hex, "hex"));
  const media = v.accepted.find((c: { pointerHex?: string }) => c.pointerHex);
  const pointer = Buffer.from(media.pointerHex, "hex");
  const bodies = [
    ...hexes(v.accepted),
    ...hexes(v.kept),
    ...hexes(v.refused),
    Buffer.from("plain words, héllo 👋", "utf8"),
    Buffer.alloc(0),
    Buffer.concat([Buffer.from([0xff, 1]), pointer]),
    Buffer.from([0xff, 2]),
    Buffer.from([0xff, 42, 1, 2, 3]),
  ];
  const full = v.rosters.find((r: { members: string[] }) => r.members.length === v.maxMembers);
  // The 32 ids of the full roster and one more, so that 33 can be tried.
  return { bodies, pointer, ids: [...full.members, sha("a 33rd member")] };
}

function rawHash(gid: Buffer, version: Buffer, roster: Buffer): Buffer {
  return crypto
    .createHash("sha256")
    .update(GROUP_ROSTER_LABEL, "utf8")
    .update(gid)
    .update(version)
    .update(roster)
    .digest();
}

/** Writes the hash a group body's content really has into its hash field,
 *  whatever the content is. A mutated roster then meets the rule it broke. */
function rehash(body: Buffer): Buffer {
  if (body.length < CONTENT_AT) return body;
  const out = Buffer.from(body);
  rawHash(out.subarray(2, 34), out.subarray(34, 38), out.subarray(CONTENT_AT)).copy(out, 38);
  return out;
}

function mutate(seed: Buffer, pool: Buffer[], rng: Rng): Buffer {
  const out = Buffer.from(seed);
  const at = out.length === 0 ? 0 : rng.int(out.length);
  switch (rng.int(12)) {
    case 0:
      return out;
    case 1:
      if (out.length > 0) out[at] = (out[at] ?? 0) ^ (1 << rng.int(8));
      return out;
    case 2: {
      // A flipped bit in the header, where every field is decisive.
      const i = rng.int(Math.min(out.length, CONTENT_AT) || 1);
      if (out.length > 0) out[i] = (out[i] ?? 0) ^ (1 << rng.int(8));
      return out;
    }
    case 3:
      return out.subarray(0, at);
    case 4:
      return Buffer.concat([out, randomBytes(rng, 1 + rng.int(8))]);
    case 5:
      if (out.length > KIND_AT) out[KIND_AT] = rng.pick([0, 1, 2, 3, 4, 200, 255, rng.int(256)]);
      return out;
    case 6:
      if (out.length > 1) out[1] = rng.pick([0, 1, 2, 3, 4, 9, 255]);
      return out;
    case 7: {
      // A u32 at a boundary: the version, the count, a name's length.
      if (out.length < 4) return out;
      const i = rng.pick([34, SEQ_AT, rng.int(out.length - 3)]);
      if (i + 4 <= out.length) out.writeUInt32BE(rng.pick([0, 1, 2, 64, 65, 0xffffffff, 0x80000000]), i);
      return out;
    }
    case 8: {
      // One body's header on another's content.
      const other = rng.pick(pool);
      return Buffer.concat([out.subarray(0, CONTENT_AT), other.subarray(Math.min(other.length, CONTENT_AT))]);
    }
    case 9: {
      // A message holding another body whole.
      const other = rng.pick(pool);
      const header = Buffer.from(out.subarray(0, CONTENT_AT));
      if (header.length > KIND_AT) header[KIND_AT] = 0;
      return Buffer.concat([header, other]);
    }
    case 10: {
      // A roster's member count, at the edges of what is allowed.
      const i = CONTENT_AT + 32;
      if (out.length >= i + 2) out.writeUInt16BE(rng.pick([0, 1, 2, 31, 32, 33, 0xffff, rng.int(40)]), i);
      return out;
    }
    default: {
      // A member, the admin or the previous hash overwritten.
      if (out.length < CONTENT_AT + 32) return out;
      const i = CONTENT_AT + 32 * rng.int(Math.floor((out.length - CONTENT_AT) / 32));
      const fill = rng.pick([Buffer.alloc(32), Buffer.alloc(32, 0xff), randomBytes(rng, 32)]);
      fill.copy(out, Math.min(i, out.length - 32));
      return out;
    }
  }
}

/** The ends of each range a name may not hold (control characters,
 *  bidirectional marks, embeddings, overrides and isolates) and the path
 *  separators, which a file name may not hold and a group name may. */
const NAME_EDGES = [
  0x00, 0x0a, 0x1f, 0x7f, 0x85, 0x9f, 0x061c, 0x200e, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0x2f, 0x5c,
];

/** A name of about the longest length allowed, most of them UTF-8. */
function someName(rng: Rng): Buffer {
  const len = rng.pick([0, 1, 8, 62, 63, 64, 65, 66, 200]);
  switch (rng.int(7)) {
    case 5:
    case 6: {
      // A character at one of those edges, or one right beside it.
      const c = rng.pick(NAME_EDGES) + rng.pick([-1, 0, 0, 1]);
      const at = rng.pick(["", "Les", "Les Amis"]);
      return Buffer.from(`${at}${String.fromCodePoint(Math.max(0, c))}${rng.bool() ? "Amis" : ""}`, "utf8");
    }
    case 0:
      return randomBytes(rng, len);
    case 1:
      return Buffer.from("é".repeat(Math.ceil(len / 2)), "utf8").subarray(0, len);
    case 2:
      return Buffer.from("👋".repeat(Math.ceil(len / 4)), "utf8").subarray(0, len);
    case 3:
      return Buffer.concat([
        Buffer.alloc(Math.max(0, len - 3), 0x61),
        rng.pick(
          [
            [0xed, 0xa0, 0x80],
            [0xc0, 0xaf],
            [0xef, 0xbb, 0xbf],
          ].map((b) => Buffer.from(b)),
        ),
      ]);
    default:
      return Buffer.alloc(len, 0x61);
  }
}

interface LooseRoster {
  admin: string;
  members: string[];
  name: Buffer;
  prevHash: Buffer;
}

/** A roster that usually holds, with one thing about it often wrong. */
function someRoster(s: Seeds, version: number, rng: Rng): LooseRoster {
  const n = rng.pick([0, 1, 1, 2, 3, 5, 31, 32, 32, 33]);
  const shuffled = [...s.ids];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    const [x, y] = [shuffled[i] ?? "", shuffled[j] ?? ""];
    shuffled[i] = y;
    shuffled[j] = x;
  }
  const members = shuffled.slice(0, n).sort();
  let admin = members.length > 0 ? rng.pick(members) : (s.ids[0] ?? "");
  let prevHash = version === 1 ? Buffer.alloc(32) : randomBytes(rng, 32);
  let name = rng.bool() ? Buffer.from("Les Amis", "utf8") : someName(rng);
  switch (rng.int(10)) {
    case 0:
      if (members.length > 1) members.reverse();
      break;
    case 1:
      if (members.length > 1) members[1] = members[0] ?? "";
      break;
    case 2:
      admin = crypto.createHash("sha256").update(admin).digest("hex");
      break;
    case 3:
      prevHash = version === 1 ? randomBytes(rng, 32) : Buffer.alloc(32);
      break;
    case 4:
      name = someName(rng);
      break;
    case 5: {
      const i = rng.int(members.length || 1);
      const j = rng.int(members.length || 1);
      const [a, b] = [members[i], members[j]];
      if (a !== undefined && b !== undefined) {
        members[i] = b;
        members[j] = a;
      }
      break;
    }
    default:
  }
  return { admin, members, name, prevHash };
}

const someVersion = (rng: Rng) => rng.pick([0, 1, 1, 1, 2, 2, 3, 0xffffffff]);

/** A roster body laid out by hand under the hash its bytes have. */
function builtRoster(s: Seeds, rng: Rng): Buffer {
  const version = someVersion(rng);
  const r = someRoster(s, version, rng);
  const hex = (id: string) => Buffer.from(id, "hex");
  const count = rng.int(8) === 0 ? rng.pick([0, r.members.length + 1, 33, 0xffff]) : r.members.length;
  const roster = Buffer.concat([
    hex(r.admin),
    u16(count),
    ...r.members.map(hex),
    u32(r.name.length),
    r.name,
    r.prevHash,
  ]);
  const gid = randomBytes(rng, 32);
  const hash = rng.int(10) === 0 ? randomBytes(rng, 32) : rawHash(gid, u32(version), roster);
  const tail = rng.int(12) === 0 ? randomBytes(rng, 1) : Buffer.alloc(0);
  return Buffer.concat([
    Buffer.from([0xff, 3]),
    gid,
    u32(version),
    hash,
    u32(rng.int(1000)),
    Buffer.from([1]),
    roster,
    tail,
  ]);
}

/** A media body, alone or in a group message, whose file name is one of
 *  `someName`: a path separator is refused there and allowed in a group's name. */
function namedMedia(s: Seeds, rng: Rng): Buffer {
  const name = someName(rng).subarray(0, 255);
  // The pointer ends with u8(len) ‖ name.
  const fixed = s.pointer.subarray(0, s.pointer.length - 1 - (s.pointer[s.pointer.length - 10] ?? 0));
  const media = Buffer.concat([Buffer.from([0xff, 1]), fixed, Buffer.from([name.length]), name]);
  if (rng.bool()) return media;
  const header = Buffer.concat([Buffer.from([0xff, 3]), randomBytes(rng, 32), u32(1), randomBytes(rng, 32), u32(0)]);
  return Buffer.concat([header, Buffer.from([0]), media]);
}

function decodeInput(s: Seeds, rng: Rng): Buffer {
  if (rng.int(3) === 0) return builtRoster(s, rng);
  if (rng.int(8) === 0) return namedMedia(s, rng);
  let body = mutate(rng.pick(s.bodies), s.bodies, rng);
  if (rng.int(4) === 0) body = mutate(body, s.bodies, rng);
  return rng.bool() ? rehash(body) : body;
}

// ── encode and hash: typed values ───────────────────────────────────────────

interface Typed {
  /** What the oracle reads. */
  line: string;
  /** The reference's verdict. */
  ts: string;
}

function rosterJson(r: LooseRoster) {
  return { admin: r.admin, members: r.members, name: r.name.toString("hex"), prevHash: r.prevHash.toString("hex") };
}

/** The roster the typed API holds, or `null` when its name is not text. */
function typedRoster(r: LooseRoster): Roster | null {
  const name = utf8(r.name);
  return name === null ? null : { admin: r.admin, members: r.members, name, prevHash: r.prevHash };
}

function hashInput(s: Seeds, rng: Rng): Typed {
  const version = rng.int(10) === 0 ? rng.pick([2 ** 32, -1, 1.5]) : someVersion(rng);
  const loose = someRoster(s, version, rng);
  const gid = randomBytes(rng, rng.int(20) === 0 ? 31 : 32);
  const roster = typedRoster(loose);
  const hash = roster && rosterHash(gid, version, roster);
  return {
    line: JSON.stringify({ gid: gid.toString("hex"), version, roster: rosterJson(loose) }),
    ts: hash ? `A ${hash.toString("hex")}` : "R",
  };
}

function encodeInput(s: Seeds, rng: Rng): Typed {
  const version = rng.int(12) === 0 ? rng.pick([2 ** 32, -1, 1.5]) : someVersion(rng);
  const seq = rng.int(12) === 0 ? rng.pick([2 ** 32, -1, 0xffffffff]) : rng.int(5000);
  const gid = randomBytes(rng, rng.int(20) === 0 ? 33 : 32);
  let hash: Buffer = randomBytes(rng, rng.int(20) === 0 ? 31 : 32);
  const json: Record<string, unknown> = { gid: gid.toString("hex"), version, seq };
  let content: GroupContent | null;
  switch (rng.int(6)) {
    case 0:
      json.kind = "leave";
      content = { kind: "leave" };
      break;
    case 1: {
      const text = rng.bool() ? Buffer.from("salut 👋", "utf8") : someName(rng);
      json.kind = "message";
      json.text = text.toString("hex");
      const words = utf8(text);
      content = words === null ? null : { kind: "message", message: { type: "text", text: words } };
      break;
    }
    case 2: {
      const bytes = mutate(s.pointer, [s.pointer], rng);
      json.kind = "message";
      json.pointer = bytes.toString("hex");
      const pointer = decodeMediaPointer(bytes);
      content = pointer && { kind: "message", message: { type: "media", pointer } };
      break;
    }
    default: {
      const loose = someRoster(s, version, rng);
      const roster = typedRoster(loose);
      json.kind = "roster";
      json.roster = rosterJson(loose);
      // Usually the roster's own hash, so that it is refused for its rule.
      const own = roster && rosterHash(gid, version, roster);
      if (own && rng.int(8) !== 0) hash = own;
      content = roster && { kind: "roster", roster };
    }
  }
  json.rosterHash = hash.toString("hex");
  const bytes = content && encodeBody({ type: "group", group: { gid, version, rosterHash: hash, seq, content } });
  return { line: JSON.stringify(json), ts: bytes ? `A ${bytes.toString("hex")}` : "R" };
}

// ── the harness ─────────────────────────────────────────────────────────────

function oracleVerdicts(o: Oracle, mode: string, lines: string[]): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "body-"));
  const batch = path.join(dir, "batch");
  // No newline at the end: an empty line is the empty body.
  fs.writeFileSync(batch, lines.join("\n"));
  try {
    const out = execFileSync(o.command, [...o.args, mode, batch], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    return out.split("\n").slice(0, -1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  const arg = (name: string, fallback: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? (args[i + 1] ?? fallback) : fallback;
  };
  const mode = arg("--mode", "decode");
  if (!["decode", "encode", "hash"].includes(mode)) {
    console.error("--mode decode | encode | hash");
    process.exit(2);
  }
  const iterations = Number(arg("--iterations", "50000"));
  const seed = Number(arg("--seed", "1"));
  const o = oracle("body");
  const rng = makeRng(seed);
  const s = seeds();
  let done = 0;
  let mismatches = 0;
  const seen = new Map<string, number>();

  while (done < iterations) {
    const n = Math.min(BATCH, iterations - done);
    const inputs: Typed[] = Array.from({ length: n }, () => {
      if (mode === "encode") return encodeInput(s, rng);
      if (mode === "hash") return hashInput(s, rng);
      const bytes = decodeInput(s, rng);
      return { line: bytes.toString("hex"), ts: decodeVerdict(bytes) };
    });
    const theirs = oracleVerdicts(
      o,
      mode,
      inputs.map((i) => i.line),
    );
    if (theirs.length !== n) {
      console.error(`❌ ${o.name} returned ${theirs.length} verdicts for ${n} inputs`);
      process.exit(2);
    }
    inputs.forEach((input, i) => {
      // What was accepted, by kind: `A group … roster …` counts as a roster.
      const words = input.ts.split(" ");
      const what =
        words[0] === "A"
          ? mode === "decode"
            ? words[1] === "group"
              ? `group ${words[6]}`
              : words[1]
            : "A"
          : words[0];
      seen.set(what ?? "", (seen.get(what ?? "") ?? 0) + 1);
      if (input.ts === theirs[i] && input.ts !== "F") return;
      mismatches++;
      fs.mkdirSync(FINDINGS, { recursive: true });
      const file = path.join(FINDINGS, `body-${mode}-${seed}-${done + i}.json`);
      fs.writeFileSync(
        file,
        JSON.stringify({ seed, mode, input: input.line, oracle: theirs[i], ts: input.ts }, null, 2),
      );
      console.error(
        `── MISMATCH: ${o.name} ${theirs[i]?.slice(0, 80)}, ts ${input.ts.slice(0, 80)}, saved ${path.relative(process.cwd(), file)}`,
      );
    });
    if (mismatches >= 10) {
      console.error("stopping after 10 mismatches — fix these first");
      process.exit(1);
    }
    done += n;
  }

  // An input set that is all refusals, or never reaches a roster, proves nothing.
  const need =
    mode === "decode"
      ? ["R", "text", "media", "unsupported", "group text", "group media", "group roster", "group leave"]
      : ["A", "R"];
  const missing = need.filter((k) => (seen.get(k) ?? 0) < 20);
  const summary = [...seen].map(([k, n]) => `${k}: ${n}`).join(", ");
  if (missing.length > 0) {
    console.error(`❌ too few inputs of: ${missing.join(", ")} (${summary})`);
    process.exit(1);
  }
  if (mismatches === 0) {
    console.log(`✅ ${iterations} ${mode} inputs (${summary}), no divergence`);
    process.exit(0);
  }
  console.error(`❌ ${mismatches} divergence(s)`);
  process.exit(1);
}

main();
