/**
 * What a member of a group seals for each other member, as
 * `core/hqchat-protocol/src/group.rs` writes and reads it. A group has no
 * key of its own: each message, roster and leave is a typed body (type 3,
 * see body.ts) sealed once per member on the ratchet the two already share.
 *
 *   group      = gid(32) ‖ u32(version) ‖ rosterHash(32) ‖ u32(seq) ‖ u8(kind) ‖ content
 *     kind 0   = message: a text or media body, as it would travel alone
 *     kind 1   = roster: admin(32) ‖ u16(n) ‖ n × member(32) ‖ u32(len) ‖ name ‖ prevHash(32)
 *     kind 2   = leave: empty
 *   rosterHash = SHA-256("hqchat/group/v1/roster" ‖ gid ‖ u32(version) ‖ roster)
 *
 * A reader refuses a version of 0; a roster without members or with more
 * than 32, with members out of ascending order (so none twice), with an
 * admin who is not a member, with a name that is not UTF-8, longer than 64
 * bytes or unsafe to display (control characters, bidirectional marks,
 * embeddings, overrides and isolates), with a previous hash at version 1 or
 * none after it, or under a hash that is not its own; a message holding
 * anything but text or media; a leave with content; and bytes cut short or
 * left over. The encoder refuses the same.
 *
 * A kind this version does not know is not refused: it is from a later
 * version and is kept unread, and so is a message holding a body from a
 * later version.
 *
 * Pinned by test/helpers/group-body-vectors.json, which the core reads too.
 */

import * as crypto from "node:crypto";
import { isPeerId } from "./identity";
import {
  decodeMediaPointer,
  encodeMediaPointer,
  isNewerMediaPointer,
  type MediaPointer,
  safeToDisplay,
} from "./media-pointer";
import { isBytes, isU32, Reader, reading, u16, u32, utf8, utf8Bytes } from "./wire";

export const GROUP_MAX_MEMBERS = 32;
export const GROUP_MAX_NAME_BYTES = 64;
export const GROUP_ROSTER_LABEL = "hqchat/group/v1/roster";

// The body types a message may or may not hold (body.ts).
const TYPED = 0xff;
const RESERVED = 0;
const MEDIA = 1;
const OPEN = 2;
const GROUP = 3;

const MESSAGE = 0;
const ROSTER = 1;
const LEAVE = 2;
const ID_BYTES = 32;
const NO_PREVIOUS = Buffer.alloc(32);

/** Who is in a group at one version, as its admin states it. Ids are hex. */
export interface Roster {
  admin: string;
  /** Every member, the admin included, ascending. */
  members: string[];
  /** May be empty; holds nothing unsafe to display. A path separator is allowed. */
  name: string;
  /** The hash of the roster one version before; zeros at version 1. */
  prevHash: Buffer;
}

export type GroupMessage = { type: "text"; text: string } | { type: "media"; pointer: MediaPointer };

export type GroupContent =
  | { kind: "message"; message: GroupMessage }
  | { kind: "roster"; roster: Roster }
  | { kind: "leave" };

export interface GroupBody {
  gid: Buffer;
  /** Which roster: the one carried, or the one the sender held. From 1. */
  version: number;
  rosterHash: Buffer;
  /** The sender's count of what it has sent to this group. */
  seq: number;
  content: GroupContent;
}

/** Whether `roster` can be version `version` of a group. */
function rosterHolds(roster: Roster, version: number): boolean {
  if (!isU32(version) || version === 0) return false;
  if (!Array.isArray(roster.members) || roster.members.length < 1 || roster.members.length > GROUP_MAX_MEMBERS) {
    return false;
  }
  if (!isPeerId(roster.admin) || !roster.members.every(isPeerId)) return false;
  // Lowercase hex of equal length orders as the bytes do.
  if (!roster.members.every((m, i) => i === 0 || (roster.members[i - 1] ?? "") < m)) return false;
  if (!roster.members.includes(roster.admin)) return false;
  const name = utf8Bytes(roster.name);
  if (!name || name.length > GROUP_MAX_NAME_BYTES || !safeToDisplay(roster.name)) return false;
  if (!isBytes(roster.prevHash, 32)) return false;
  return (version === 1) === roster.prevHash.equals(NO_PREVIOUS);
}

/** `admin ‖ u16(n) ‖ members ‖ u32(len) ‖ name ‖ prevHash`, for a roster that holds. */
function rosterWire(roster: Roster): Buffer {
  const name = Buffer.from(roster.name, "utf8");
  return Buffer.concat([
    Buffer.from(roster.admin, "hex"),
    u16(roster.members.length),
    ...roster.members.map((m) => Buffer.from(m, "hex")),
    u32(name.length),
    name,
    roster.prevHash,
  ]);
}

function hashWire(gid: Buffer, version: number, roster: Buffer): Buffer {
  return crypto
    .createHash("sha256")
    .update(GROUP_ROSTER_LABEL, "utf8")
    .update(gid)
    .update(u32(version))
    .update(roster)
    .digest();
}

/** The hash that names `roster` as version `version` of group `gid`; `null`
 *  for a roster that breaks a rule, which has no hash. */
export function rosterHash(gid: Buffer, version: number, roster: Roster): Buffer | null {
  if (!isBytes(gid, 32) || !rosterHolds(roster, version)) return null;
  return hashWire(gid, version, rosterWire(roster));
}

function encodeContent(g: GroupBody): { kind: number; bytes: Buffer } | null {
  const c = g.content;
  switch (c.kind) {
    case "message": {
      if (c.message.type === "text") {
        const text = utf8Bytes(c.message.text);
        return text && { kind: MESSAGE, bytes: text };
      }
      const pointer = encodeMediaPointer(c.message.pointer);
      return pointer && { kind: MESSAGE, bytes: Buffer.concat([Buffer.from([TYPED, MEDIA]), pointer]) };
    }
    case "roster": {
      if (!rosterHolds(c.roster, g.version)) return null;
      const wire = rosterWire(c.roster);
      if (!hashWire(g.gid, g.version, wire).equals(g.rosterHash)) return null;
      return { kind: ROSTER, bytes: wire };
    }
    case "leave":
      return { kind: LEAVE, bytes: Buffer.alloc(0) };
    default:
      return null;
  }
}

/** The body's bytes after the type byte, or `null` for one a reader would refuse. */
export function encodeGroup(g: GroupBody): Buffer | null {
  if (!isBytes(g.gid, 32) || !isBytes(g.rosterHash, 32)) return null;
  if (!isU32(g.version) || g.version === 0 || !isU32(g.seq)) return null;
  const content = encodeContent(g);
  if (!content) return null;
  return Buffer.concat([g.gid, u32(g.version), g.rosterHash, u32(g.seq), Buffer.from([content.kind]), content.bytes]);
}

function readRoster(r: Reader, version: number): Roster | null {
  const admin = r.take(ID_BYTES).toString("hex");
  const n = r.u16();
  if (n > GROUP_MAX_MEMBERS) return null;
  const members: string[] = [];
  for (let i = 0; i < n; i++) members.push(r.take(ID_BYTES).toString("hex"));
  const nameLen = r.u32();
  if (nameLen > GROUP_MAX_NAME_BYTES) return null;
  const name = utf8(r.take(nameLen));
  if (name === null) return null;
  const prevHash = r.take(32);
  if (r.remaining !== 0) return null;
  const roster = { admin, members, name, prevHash };
  return rosterHolds(roster, version) ? roster : null;
}

/** What a message holds: text or media, `"newer"` for a typed body or a
 *  pointer from a later version, `null` for anything else. */
function readMessage(inner: Buffer): GroupMessage | "newer" | null {
  if (inner[0] !== TYPED) {
    const text = utf8(inner);
    return text === null ? null : { type: "text", text };
  }
  const type = inner[1];
  if (type === undefined || type === RESERVED || type === OPEN || type === GROUP) return null;
  if (type !== MEDIA) return "newer";
  const rest = inner.subarray(2);
  if (isNewerMediaPointer(rest)) return "newer";
  const pointer = decodeMediaPointer(rest);
  return pointer && { type: "media", pointer };
}

/** Reads the bytes after the type byte: a body, `"newer"` for one from a
 *  later version (to keep as it came), or `null` for one to refuse. */
export function decodeGroup(bytes: Buffer): GroupBody | "newer" | null {
  return reading(() => {
    const r = new Reader(bytes);
    const gid = r.take(32);
    const version = r.u32();
    const hash = r.take(32);
    const seq = r.u32();
    const kind = r.u8();
    if (version === 0) return null;
    const header = { gid, version, rosterHash: hash, seq };
    if (kind === MESSAGE) {
      const message = readMessage(r.rest());
      if (message === null || message === "newer") return message;
      return { ...header, content: { kind: "message", message } };
    }
    if (kind === ROSTER) {
      const carried = bytes.subarray(bytes.length - r.remaining);
      const roster = readRoster(r, version);
      if (!roster || !hashWire(gid, version, carried).equals(hash)) return null;
      return { ...header, content: { kind: "roster", roster } };
    }
    if (kind === LEAVE) {
      return r.remaining === 0 ? { ...header, content: { kind: "leave" } } : null;
    }
    return "newer";
  });
}
