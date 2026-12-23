// Regenerates test/helpers/group-body-vectors.json.
//
//   npx tsx test/reference/vectors/gen-group-body-vectors.ts > test/helpers/group-body-vectors.json
//
// The group body (test/reference/protocol/group.ts, core/hqchat-protocol/src/group.rs)
// is what a member seals for each other member. Two clients that disagree
// about one byte of a roster hash disagree about who is in the group, and a
// rule one of them does not enforce is a roster only the other refuses. So
// both suites READ this file: test/unit/group-body.test.ts and
// core/hqchat-protocol/tests/group_vectors.rs.
//
// `accepted` bodies are written by the reference encoder from the fields
// beside them. `kept` and `refused` bodies are laid out by hand here, since
// no encoder writes them: each `refused` case breaks the one rule it names
// and is otherwise well-formed.

import * as crypto from "node:crypto";
import { BODY_GROUP, BODY_TYPED, encodeBody } from "../protocol/body";
import {
  GROUP_MAX_MEMBERS,
  GROUP_MAX_NAME_BYTES,
  GROUP_ROSTER_LABEL,
  type GroupBody,
  type Roster,
  rosterHash,
} from "../protocol/group";
import { blobLayout, encodeMediaPointer, type MediaPointer } from "../protocol/media-pointer";
import { u16, u32 } from "../protocol/wire";

const digest = (label: string) => crypto.createHash("sha256").update(`hqchat/group-vectors/${label}`, "utf8").digest();
const must = <T>(value: T | null, what: string): T => {
  if (value === null) throw new Error(`the reference refused ${what}`);
  return value;
};

const gid = digest("gid");
const otherGid = digest("another gid");
const ids = Array.from({ length: 33 }, (_, i) => digest(`member ${i}`).toString("hex")).sort();
const [a, b, c, d] = ids as [string, string, string, string];
const ZERO = Buffer.alloc(32);
const someHash = digest("a roster hash");

// ── rosters, each the next version of one group ─────────────────────────────

const alone: Roster = { admin: a, members: [a], name: "", prevHash: ZERO };
const aloneHash = must(rosterHash(gid, 1, alone), "the first roster");
const three: Roster = { admin: a, members: [a, b, c], name: "Les Amis", prevHash: aloneHash };
const threeHash = must(rosterHash(gid, 2, three), "the second roster");
const handover: Roster = { admin: c, members: [a, b, c, d], name: "Les Amis 🎉", prevHash: threeHash };
const handoverHash = must(rosterHash(gid, 3, handover), "the third roster");
const full: Roster = {
  admin: ids[31] as string,
  members: ids.slice(0, GROUP_MAX_MEMBERS),
  name: "é".repeat(GROUP_MAX_NAME_BYTES / 2),
  prevHash: handoverHash,
};

/** The nearest neighbours of what a name may not hold (`notInAName` below), which it may. */
const neighbours = String.fromCodePoint(0x20, 0x7e, 0xa0, 0x061b, 0x200d, 0x2029, 0x202f, 0x2065, 0x206a);

const rosterCases = [
  { label: "the creator alone, unnamed", version: 1, roster: alone },
  { label: "three members and a name", version: 2, roster: three },
  { label: "the admin hands over and a fourth member joins", version: 3, roster: handover },
  { label: "32 members and a 64-byte name", version: 4, roster: full },
  { label: "the largest version", version: 0xffffffff, roster: { ...three, prevHash: someHash } },
  {
    label: "a name of the characters nearest the ones refused",
    version: 5,
    roster: { ...alone, name: neighbours, prevHash: someHash },
  },
  // A path separator is refused in a file name and means nothing in a group's.
  { label: "a name with a slash", version: 6, roster: { ...alone, name: "Famille / Amis", prevHash: someHash } },
  { label: "a name with a backslash", version: 7, roster: { ...alone, name: "Famille \\ Amis", prevHash: someHash } },
];

const rosterFields = (r: Roster) => ({
  admin: r.admin,
  members: r.members,
  name: r.name,
  nameHex: Buffer.from(r.name, "utf8").toString("hex"),
  prevHash: r.prevHash.toString("hex"),
});

// ── a media pointer, as a 3000-byte picture would have ──────────────────────

const pointer: MediaPointer = {
  kind: "image",
  blobId: digest("blob id"),
  secret: digest("file secret"),
  hash: digest("blob hash"),
  ...blobLayout(3000),
  deleteToken: digest("delete token"),
  width: 800,
  height: 600,
  durationMs: 0,
  preview: digest("preview"),
  name: "plage.jpg",
};
const pointerBytes = must(encodeMediaPointer(pointer), "the pointer");

// ── accepted ────────────────────────────────────────────────────────────────

const header = (version: number, seq: number) => ({ gid, version, rosterHash: someHash, seq });
const accepted: Array<{ label: string; group: GroupBody }> = [
  {
    label: "a text message",
    group: { ...header(2, 0), content: { kind: "message", message: { type: "text", text: "salut" } } },
  },
  {
    label: "text beyond ASCII, the largest version and count",
    group: {
      ...header(0xffffffff, 0xffffffff),
      content: { kind: "message", message: { type: "text", text: "à demain 👋" } },
    },
  },
  {
    label: "an empty text message",
    group: { ...header(1, 7), content: { kind: "message", message: { type: "text", text: "" } } },
  },
  {
    label: "a media message",
    group: { ...header(2, 1), content: { kind: "message", message: { type: "media", pointer } } },
  },
  ...rosterCases.map(({ label, version, roster }, i) => ({
    label: `a roster: ${label}`,
    group: {
      gid,
      version,
      rosterHash: must(rosterHash(gid, version, roster), label),
      seq: i,
      content: { kind: "roster" as const, roster },
    },
  })),
  { label: "a leave", group: { ...header(3, 12), content: { kind: "leave" } } },
];

const acceptedCase = ({ label, group }: { label: string; group: GroupBody }) => {
  const c = group.content;
  return {
    label,
    hex: must(encodeBody({ type: "group", group }), label).toString("hex"),
    gid: group.gid.toString("hex"),
    version: group.version,
    rosterHash: group.rosterHash.toString("hex"),
    seq: group.seq,
    kind: c.kind,
    ...(c.kind === "message" && c.message.type === "text" ? { text: c.message.text } : {}),
    ...(c.kind === "message" && c.message.type === "media" ? { pointerHex: pointerBytes.toString("hex") } : {}),
    ...(c.kind === "roster" ? { roster: rosterFields(c.roster) } : {}),
  };
};

// ── bodies no encoder writes, laid out by hand ──────────────────────────────

const MESSAGE = 0;
const ROSTER = 1;
const LEAVE = 2;
const hex = (id: string) => Buffer.from(id, "hex");

function rawGroup(version: number, hash: Buffer, seq: number, kind: number, content: Buffer, group = gid): Buffer {
  return Buffer.concat([
    Buffer.from([BODY_TYPED, BODY_GROUP]),
    group,
    u32(version),
    hash,
    u32(seq),
    Buffer.from([kind]),
    content,
  ]);
}

/** `n` is written as given, so a case can state a count the bytes do not hold. */
function rawRoster(admin: string, n: number, members: string[], name: Buffer, prev: Buffer): Buffer {
  return Buffer.concat([hex(admin), u16(n), ...members.map(hex), u32(name.length), name, prev]);
}

function rawHash(version: number, roster: Buffer, group = gid): Buffer {
  return crypto
    .createHash("sha256")
    .update(GROUP_ROSTER_LABEL, "utf8")
    .update(group)
    .update(u32(version))
    .update(roster)
    .digest();
}

/** A roster body under the hash its bytes have, so only the roster is at fault. */
const rosterBody = (version: number, roster: Buffer) => rawGroup(version, rawHash(version, roster), 1, ROSTER, roster);
const message = (inner: Buffer) => rawGroup(1, someHash, 1, MESSAGE, inner);
const text = (s: string) => Buffer.from(s, "utf8");
const media = Buffer.concat([Buffer.from([BODY_TYPED, 1]), pointerBytes]);
const laterPointerVersion = Buffer.from(media);
laterPointerVersion[2] = 2;
const laterPointerKind = Buffer.from(media);
laterPointerKind[3] = 200;

const kept = [
  { label: "kind 3, with content", body: rawGroup(5, someHash, 9, 3, text("from a later version")) },
  { label: "kind 200, empty", body: rawGroup(5, someHash, 9, 200, Buffer.alloc(0)) },
  { label: "kind 255", body: rawGroup(1, someHash, 0, 255, Buffer.from([0])) },
  { label: "a message holding a body of type 9", body: message(Buffer.from([BODY_TYPED, 9, 1, 2, 3])) },
  { label: "a message holding a media pointer of version 2", body: message(laterPointerVersion) },
  { label: "a message holding a media pointer of kind 200", body: message(laterPointerKind) },
];

const good = rawRoster(a, 3, [a, b, c], text("Les Amis"), ZERO);
const goodBody = rosterBody(1, good);
const flipped = Buffer.from(rawHash(1, good));
flipped[0] = (flipped[0] ?? 0) ^ 1;
const lyingNameLength = Buffer.concat([hex(a), u16(1), hex(a), u32(0xffffffff), text("abc"), ZERO]);
const oneBit = Buffer.alloc(32);
oneBit[31] = 1;

/** What is unsafe to display, in a group name as in a media file name. */
const notInAName: Array<[string, number[]]> = [
  ["a control character", [0x00, 0x0a, 0x1f, 0x7f, 0x85, 0x9f]],
  ["a bidirectional mark", [0x061c, 0x200e, 0x200f]],
  ["a bidirectional embedding or override", [0x202a, 0x202b, 0x202c, 0x202d, 0x202e]],
  ["a bidirectional isolate", [0x2066, 0x2067, 0x2068, 0x2069]],
];
const codePoint = (c: number) => `U+${c.toString(16).toUpperCase().padStart(4, "0")}`;
const named = (name: string) => rosterBody(1, rawRoster(a, 1, [a], text(name), ZERO));

const refused: Array<{ rule: string; label: string; body: Buffer }> = [
  { rule: "version", label: "a message at version 0", body: rawGroup(0, someHash, 1, MESSAGE, text("hi")) },
  { rule: "version", label: "a leave at version 0", body: rawGroup(0, someHash, 1, LEAVE, Buffer.alloc(0)) },
  { rule: "version", label: "a roster at version 0", body: rosterBody(0, good) },
  { rule: "version", label: "a later kind at version 0", body: rawGroup(0, someHash, 1, 200, text("later")) },

  { rule: "members", label: "no members", body: rosterBody(1, rawRoster(a, 0, [], text(""), ZERO)) },
  { rule: "members", label: "33 members", body: rosterBody(1, rawRoster(a, 33, ids, text(""), ZERO)) },

  { rule: "order", label: "two members swapped", body: rosterBody(1, rawRoster(a, 3, [a, c, b], text(""), ZERO)) },
  { rule: "order", label: "a member twice", body: rosterBody(1, rawRoster(a, 3, [a, b, b], text(""), ZERO)) },

  {
    rule: "admin",
    label: "an admin who is not a member",
    body: rosterBody(1, rawRoster(d, 3, [a, b, c], text(""), ZERO)),
  },

  { rule: "name", label: "65 bytes", body: rosterBody(1, rawRoster(a, 1, [a], text("a".repeat(65)), ZERO)) },
  { rule: "name", label: "a cut UTF-8 sequence", body: rosterBody(1, rawRoster(a, 1, [a], Buffer.from([0xc3]), ZERO)) },
  {
    rule: "name",
    label: "a byte UTF-8 never holds",
    body: rosterBody(1, rawRoster(a, 1, [a], Buffer.from([0x61, 0xff]), ZERO)),
  },
  {
    rule: "name",
    label: "an encoded surrogate",
    body: rosterBody(1, rawRoster(a, 1, [a], Buffer.from([0xed, 0xa0, 0x80]), ZERO)),
  },
  {
    rule: "name",
    label: "an overlong encoding",
    body: rosterBody(1, rawRoster(a, 1, [a], Buffer.from([0xc0, 0xaf]), ZERO)),
  },
  { rule: "name", label: "a length past the end", body: rosterBody(1, lyingNameLength) },
  ...notInAName.flatMap(([what, points]) =>
    points.map((c) => ({
      rule: "name",
      label: `${what}, ${codePoint(c)}`,
      body: named(`Les${String.fromCodePoint(c)}Amis`),
    })),
  ),

  {
    rule: "prevHash",
    label: "a previous hash at version 1",
    body: rosterBody(1, rawRoster(a, 1, [a], text(""), someHash)),
  },
  {
    rule: "prevHash",
    label: "one bit of a previous hash at version 1",
    body: rosterBody(1, rawRoster(a, 1, [a], text(""), oneBit)),
  },
  {
    rule: "prevHash",
    label: "no previous hash at version 2",
    body: rosterBody(2, rawRoster(a, 1, [a], text(""), ZERO)),
  },

  { rule: "rosterHash", label: "one bit flipped", body: rawGroup(1, flipped, 1, ROSTER, good) },
  {
    rule: "rosterHash",
    label: "the hash of the same roster in another group",
    body: rawGroup(1, rawHash(1, good, otherGid), 1, ROSTER, good),
  },
  {
    rule: "rosterHash",
    label: "a roster moved to another group",
    body: rawGroup(1, rawHash(1, good), 1, ROSTER, good, otherGid),
  },
  { rule: "rosterHash", label: "the hash of another roster", body: rawGroup(1, someHash, 1, ROSTER, good) },

  { rule: "inner", label: "a group in a group", body: message(message(text("hi"))) },
  {
    rule: "inner",
    label: "a group of a later kind in a group",
    body: message(rawGroup(1, someHash, 1, 200, Buffer.alloc(0))),
  },
  { rule: "inner", label: "an open", body: message(Buffer.from([BODY_TYPED, 2])) },
  { rule: "inner", label: "typed without a type", body: message(Buffer.from([BODY_TYPED])) },
  { rule: "inner", label: "the reserved type", body: message(Buffer.from([BODY_TYPED, 0])) },
  { rule: "inner", label: "media without a pointer", body: message(Buffer.from([BODY_TYPED, 1])) },
  { rule: "inner", label: "a pointer with a trailing byte", body: message(Buffer.concat([media, Buffer.from([0])])) },
  { rule: "inner", label: "text that is not UTF-8", body: message(Buffer.from([0x68, 0x69, 0xc3])) },

  { rule: "leave", label: "a leave with one byte", body: rawGroup(1, someHash, 1, LEAVE, Buffer.from([0])) },
  { rule: "leave", label: "a leave with words", body: rawGroup(1, someHash, 1, LEAVE, text("bye")) },

  { rule: "trailing", label: "a byte after a roster", body: Buffer.concat([goodBody, Buffer.from([0])]) },

  { rule: "truncated", label: "nothing after the type", body: Buffer.from([BODY_TYPED, BODY_GROUP]) },
  { rule: "truncated", label: "a header without its kind", body: goodBody.subarray(0, 74) },
  { rule: "truncated", label: "a roster body without a roster", body: goodBody.subarray(0, 75) },
  { rule: "truncated", label: "a roster cut in a member", body: goodBody.subarray(0, 75 + 34 + 40) },
  { rule: "truncated", label: "a roster without its last byte", body: goodBody.subarray(0, goodBody.length - 1) },
  {
    rule: "truncated",
    label: "a count of one member more than is there",
    body: rosterBody(1, rawRoster(a, 4, [a, b, c], text(""), ZERO)),
  },
];

process.stdout.write(
  `${JSON.stringify(
    {
      _comment:
        "The group body: 0xFF 3 gid(32) u32(version) rosterHash(32) u32(seq) u8(kind) content, and the roster hash " +
        "SHA-256(label gid u32(version) admin u16(n) members u32(len) name prevHash). `accepted` bodies decode to " +
        "the fields beside them and encode back to `hex`; `kept` bodies are from a later version and are held " +
        "unread, as typed bodies of type 3; `refused` bodies each break the rule they name. Asserted by " +
        "services/server/test/unit/group-body.test.ts and core/hqchat-protocol/tests/group_vectors.rs, both of " +
        "which READ this file. Regenerate with test/reference/vectors/gen-group-body-vectors.ts.",
      version: 1,
      type: BODY_GROUP,
      rosterLabel: GROUP_ROSTER_LABEL,
      maxMembers: GROUP_MAX_MEMBERS,
      maxNameBytes: GROUP_MAX_NAME_BYTES,
      rosters: rosterCases.map(({ label, version, roster }) => ({
        label,
        gid: gid.toString("hex"),
        version,
        ...rosterFields(roster),
        hash: must(rosterHash(gid, version, roster), label).toString("hex"),
      })),
      accepted: accepted.map(acceptedCase),
      kept: kept.map(({ label, body }) => ({ label, hex: body.toString("hex") })),
      refused: refused.map(({ rule, label, body }) => ({ rule, label, hex: body.toString("hex") })),
    },
    null,
    2,
  )}\n`,
);
