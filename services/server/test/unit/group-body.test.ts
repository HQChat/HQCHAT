// The group body (test/reference/protocol/group.ts): what a member seals for
// each other member, and every rule a reader holds it to.
//
// The vectors are READ from the file the Rust core reads too
// (core/hqchat-protocol/tests/group_vectors.rs). Two clients that disagree
// about one byte of a roster hash disagree about who is in the group, and a
// rule only one of them enforces is a roster only the other refuses.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { BODY_GROUP, BODY_TYPED, type Body, decodeBody, encodeBody } from "../reference/protocol/body";
import {
  GROUP_MAX_MEMBERS,
  GROUP_MAX_NAME_BYTES,
  GROUP_ROSTER_LABEL,
  type GroupBody,
  type Roster,
  rosterHash,
} from "../reference/protocol/group";
import { decodeMediaPointer } from "../reference/protocol/media-pointer";

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "helpers", "group-body-vectors.json"), "utf8"));
const RULES = [
  "version",
  "members",
  "order",
  "admin",
  "name",
  "prevHash",
  "rosterHash",
  "inner",
  "leave",
  "trailing",
  "truncated",
];

const bytes = (hex: string) => Buffer.from(hex, "hex");
const rosterOf = (r: any): Roster => ({
  admin: r.admin,
  members: r.members,
  name: r.name,
  prevHash: bytes(r.prevHash),
});

/** The typed value a vector's fields describe. */
function groupOf(v: any): GroupBody {
  const header = { gid: bytes(v.gid), version: v.version, rosterHash: bytes(v.rosterHash), seq: v.seq };
  if (v.kind === "roster") return { ...header, content: { kind: "roster", roster: rosterOf(v.roster) } };
  if (v.kind === "leave") return { ...header, content: { kind: "leave" } };
  if (v.text !== undefined) {
    return { ...header, content: { kind: "message", message: { type: "text", text: v.text } } };
  }
  const pointer = decodeMediaPointer(bytes(v.pointerHex));
  assert.ok(pointer, "the vector's pointer");
  return { ...header, content: { kind: "message", message: { type: "media", pointer } } };
}

test("the vector file describes this implementation", () => {
  assert.equal(vectors.version, 1);
  assert.equal(vectors.type, BODY_GROUP);
  assert.equal(vectors.rosterLabel, GROUP_ROSTER_LABEL);
  assert.equal(vectors.maxMembers, GROUP_MAX_MEMBERS);
  assert.equal(vectors.maxNameBytes, GROUP_MAX_NAME_BYTES);
  assert.ok(vectors.rosters.length >= 4 && vectors.accepted.length >= 8 && vectors.kept.length >= 4);
});

test("every refusal rule has a vector", () => {
  const covered = new Set(vectors.refused.map((v: any) => v.rule));
  assert.deepEqual([...covered].sort(), [...RULES].sort());
});

for (const v of vectors.rosters) {
  test(`roster hash: ${v.label}`, () => {
    assert.equal(Buffer.from(v.name, "utf8").toString("hex"), v.nameHex, "the name's bytes");
    assert.equal(rosterHash(bytes(v.gid), v.version, rosterOf(v))?.toString("hex"), v.hash);
  });
}

for (const v of vectors.accepted) {
  test(`accepted: ${v.label}`, () => {
    const wire = bytes(v.hex);
    assert.deepEqual(decodeBody(wire), { type: "group", group: groupOf(v) }, "decoded fields");
    assert.equal(encodeBody({ type: "group", group: groupOf(v) })?.toString("hex"), v.hex, "encoded bytes");
  });
}

for (const v of vectors.kept) {
  test(`kept for a later version: ${v.label}`, () => {
    const wire = bytes(v.hex);
    const body = decodeBody(wire);
    assert.deepEqual(body, { type: "unsupported", kind: BODY_GROUP, bytes: wire.subarray(2) });
    assert.ok(body);
    assert.equal(encodeBody(body)?.toString("hex"), v.hex, "it encodes back as it came");
  });
}

for (const v of vectors.refused) {
  test(`refused (${v.rule}): ${v.label}`, () => {
    assert.equal(decodeBody(bytes(v.hex)), null);
    // And it cannot be sent as a body this version merely cannot read.
    assert.equal(encodeBody({ type: "unsupported", kind: BODY_GROUP, bytes: bytes(v.hex).subarray(2) }), null);
  });
}

// ── the encoder refuses what the decoder refuses ────────────────────────────

const gid = bytes(vectors.rosters[0].gid);
const three = rosterOf(vectors.rosters[1]);
const [a, b, c] = three.members as [string, string, string];
const ZERO = Buffer.alloc(32);

/** A roster body under the hash the reference gives it, or zeros where it has none. */
function rosterBody(version: number, roster: Roster): Body {
  const hash = rosterHash(gid, version, roster) ?? ZERO;
  return { type: "group", group: { gid, version, rosterHash: hash, seq: 1, content: { kind: "roster", roster } } };
}

const unsendable: Array<[string, Body]> = [
  ["version 0", rosterBody(0, { ...three, prevHash: ZERO })],
  ["no members", rosterBody(1, { admin: a, members: [], name: "", prevHash: ZERO })],
  [
    "33 members",
    rosterBody(1, {
      admin: "00".repeat(32),
      members: Array.from({ length: 33 }, (_, i) => i.toString(16).padStart(2, "0").repeat(32)),
      name: "",
      prevHash: ZERO,
    }),
  ],
  ["members out of order", rosterBody(1, { admin: a, members: [b, a], name: "", prevHash: ZERO })],
  ["a member twice", rosterBody(1, { admin: a, members: [a, a], name: "", prevHash: ZERO })],
  ["an admin who is not a member", rosterBody(1, { admin: c, members: [a, b], name: "", prevHash: ZERO })],
  ["an id that is not an id", rosterBody(1, { admin: a, members: [a, b.toUpperCase()], name: "", prevHash: ZERO })],
  ["a 65-byte name", rosterBody(1, { admin: a, members: [a], name: "a".repeat(65), prevHash: ZERO })],
  ["a name with a lone surrogate", rosterBody(1, { admin: a, members: [a], name: "\ud800", prevHash: ZERO })],
  ...[0x0a, 0x7f, 0x9f, 0x061c, 0x200f, 0x202e, 0x2066].map((c): [string, Body] => [
    `a name holding U+${c.toString(16).toUpperCase().padStart(4, "0")}`,
    rosterBody(1, { admin: a, members: [a], name: `Les${String.fromCodePoint(c)}Amis`, prevHash: ZERO }),
  ]),
  ["a previous hash at version 1", rosterBody(1, { admin: a, members: [a], name: "", prevHash: three.prevHash })],
  ["no previous hash at version 2", rosterBody(2, { admin: a, members: [a], name: "", prevHash: ZERO })],
  [
    "a roster under another roster's hash",
    {
      type: "group",
      group: { gid, version: 2, rosterHash: three.prevHash, seq: 1, content: { kind: "roster", roster: three } },
    },
  ],
  [
    "a message at version 0",
    {
      type: "group",
      group: {
        gid,
        version: 0,
        rosterHash: ZERO,
        seq: 1,
        content: { kind: "message", message: { type: "text", text: "hi" } },
      },
    },
  ],
  [
    "a count that does not fit",
    { type: "group", group: { gid, version: 1, rosterHash: ZERO, seq: 2 ** 32, content: { kind: "leave" } } },
  ],
  [
    "a group id of 31 bytes",
    {
      type: "group",
      group: { gid: gid.subarray(1), version: 1, rosterHash: ZERO, seq: 0, content: { kind: "leave" } },
    },
  ],
];

for (const [what, body] of unsendable) {
  test(`the encoder refuses ${what}`, () => {
    assert.equal(encodeBody(body), null);
  });
}

test("every class of character a name may not hold has a refused vector", () => {
  const labels = vectors.refused.filter((v: any) => v.rule === "name").map((v: any) => v.label);
  for (const what of [
    "a control character",
    "a bidirectional mark",
    "a bidirectional embedding or override",
    "a bidirectional isolate",
  ]) {
    assert.ok(
      labels.some((l: string) => l.startsWith(what)),
      what,
    );
  }
});

test("a path separator means nothing in a group name and is accepted", () => {
  for (const separator of ["/", "\\"]) {
    const v = vectors.accepted.find((c: any) => c.kind === "roster" && c.roster.name.includes(separator));
    assert.ok(v, `an accepted roster named with ${separator}`);
    assert.equal(decodeBody(bytes(v.hex))?.type, "group");
    const roster = { admin: a, members: [a], name: `Famille ${separator} Amis`, prevHash: ZERO };
    assert.ok(rosterHash(gid, 1, roster));
    assert.ok(encodeBody(rosterBody(1, roster)));
  }
});

test("a roster that breaks a rule has no hash", () => {
  assert.equal(rosterHash(gid, 1, { admin: a, members: [a], name: "Les\u202eAmis", prevHash: ZERO }), null);
  assert.equal(rosterHash(gid, 1, { admin: a, members: [b, a], name: "", prevHash: ZERO }), null);
  assert.equal(rosterHash(gid, 0, { admin: a, members: [a], name: "", prevHash: ZERO }), null);
});

// ── the bodies around it ────────────────────────────────────────────────────

test("text is its UTF-8 bytes, and nothing typed reads as text", () => {
  for (const text of ["", "hello", "héllo 👋", "\u0000", "\ufeffbom"]) {
    const wire = encodeBody({ type: "text", text });
    assert.deepEqual(wire, Buffer.from(text, "utf8"));
    assert.deepEqual(decodeBody(wire as Buffer), { type: "text", text });
  }
  assert.equal(decodeBody(Buffer.from([0xc3])), null);
  assert.equal(decodeBody(Buffer.from([0x61, 0xff])), null);
  for (const v of [...vectors.accepted, ...vectors.kept]) {
    assert.equal(bytes(v.hex)[0], BODY_TYPED);
  }
});

test("an open is two bytes, an unknown type is kept, a known one is never sent as unknown", () => {
  assert.deepEqual(encodeBody({ type: "open" }), Buffer.from([BODY_TYPED, 2]));
  assert.deepEqual(decodeBody(Buffer.from([BODY_TYPED, 2])), { type: "open" });
  assert.equal(decodeBody(Buffer.from([BODY_TYPED, 2, 0])), null);
  assert.equal(decodeBody(Buffer.from([BODY_TYPED])), null);
  assert.equal(decodeBody(Buffer.from([BODY_TYPED, 0])), null);
  assert.equal(decodeBody(Buffer.from([BODY_TYPED, 1])), null);

  const later = Buffer.from([BODY_TYPED, 42, 1, 2, 3]);
  const kept = decodeBody(later);
  assert.deepEqual(kept, { type: "unsupported", kind: 42, bytes: Buffer.from([1, 2, 3]) });
  assert.deepEqual(encodeBody(kept as Body), later);

  for (const kind of [0, 1, 2, 3]) {
    assert.equal(encodeBody({ type: "unsupported", kind, bytes: Buffer.alloc(0) }), null, `type ${kind}`);
  }
});

test("a media body round-trips, and a pointer from a later version is kept", () => {
  const media = vectors.accepted.find((v: any) => v.pointerHex);
  const wire = Buffer.concat([Buffer.from([BODY_TYPED, 1]), bytes(media.pointerHex)]);
  const body = decodeBody(wire);
  assert.equal(body?.type, "media");
  assert.deepEqual(encodeBody(body as Body), wire);
  assert.equal(decodeBody(Buffer.concat([wire, Buffer.from([0])])), null, "a trailing byte");

  const laterVersion = Buffer.from(wire);
  laterVersion[2] = 2;
  const laterKind = Buffer.from(wire);
  laterKind[3] = 200;
  for (const later of [laterVersion, laterKind]) {
    const kept = decodeBody(later);
    assert.deepEqual(kept, { type: "unsupported", kind: 1, bytes: later.subarray(2) });
    assert.deepEqual(encodeBody(kept as Body), later);
  }
  assert.equal(encodeBody({ type: "unsupported", kind: 1, bytes: wire.subarray(2) }), null);
});

test("groups nested ten thousand deep are refused", () => {
  let wire = bytes(vectors.accepted[0].hex);
  const header = wire.subarray(0, 75);
  for (let i = 0; i < 10_000; i++) wire = Buffer.concat([header, wire]);
  assert.equal(decodeBody(wire), null);
});
