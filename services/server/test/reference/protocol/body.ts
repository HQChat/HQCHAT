/**
 * What a message's plaintext holds, before padding, as
 * `core/hqchat-protocol/src/body.rs` writes and reads it.
 *
 *   text      = UTF-8 bytes
 *   typed     = 0xFF ‖ u8(type) ‖ content
 *     type 1  = media: a MediaPointer (media-pointer.ts)
 *     type 2  = open: empty; starts a session, shown nowhere
 *     type 3  = group: a GroupBody (group.ts)
 *
 * 0xFF never occurs in UTF-8, so nothing typed reads as text. A type this
 * version does not know is kept as `unsupported`, and so is a media pointer
 * or a group body from a later version: the message is authentic, so it is
 * received and left for a version that can read it.
 */

import { decodeGroup, encodeGroup, type GroupBody } from "./group";
import { decodeMediaPointer, encodeMediaPointer, isNewerMediaPointer, type MediaPointer } from "./media-pointer";
import { utf8, utf8Bytes } from "./wire";

/** The first byte of every body that is not text. */
export const BODY_TYPED = 0xff;
export const BODY_MEDIA = 1;
export const BODY_OPEN = 2;
export const BODY_GROUP = 3;
const RESERVED = 0;

export type Body =
  | { type: "text"; text: string }
  | { type: "media"; pointer: MediaPointer }
  | { type: "open" }
  | { type: "group"; group: GroupBody }
  /** `bytes` is everything after the type byte `kind`. */
  | { type: "unsupported"; kind: number; bytes: Buffer };

function typed(type: number, content: Buffer | null): Buffer | null {
  return content && Buffer.concat([Buffer.from([BODY_TYPED, type]), content]);
}

/** The plaintext to pad and seal, or `null` for a body no reader would accept. */
export function encodeBody(b: Body): Buffer | null {
  switch (b.type) {
    case "text":
      return utf8Bytes(b.text);
    case "media":
      return typed(BODY_MEDIA, encodeMediaPointer(b.pointer));
    case "open":
      return Buffer.from([BODY_TYPED, BODY_OPEN]);
    case "group":
      return typed(BODY_GROUP, encodeGroup(b.group));
    case "unsupported": {
      if (!Number.isInteger(b.kind) || b.kind < 0 || b.kind > 0xff || !Buffer.isBuffer(b.bytes)) return null;
      // A type this version reads is never sent as one it cannot.
      if (b.kind === RESERVED || b.kind === BODY_OPEN) return null;
      if (b.kind === BODY_MEDIA && !isNewerMediaPointer(b.bytes)) return null;
      if (b.kind === BODY_GROUP && decodeGroup(b.bytes) !== "newer") return null;
      return typed(b.kind, b.bytes);
    }
    default:
      return null;
  }
}

/** Reads an opened plaintext, or `null` for one to refuse. */
export function decodeBody(bytes: Buffer): Body | null {
  if (bytes[0] !== BODY_TYPED) {
    const text = utf8(bytes);
    return text === null ? null : { type: "text", text };
  }
  const kind = bytes[1];
  if (kind === undefined || kind === RESERVED) return null;
  const rest = bytes.subarray(2);
  const unsupported: Body = { type: "unsupported", kind, bytes: rest };
  switch (kind) {
    case BODY_MEDIA: {
      if (isNewerMediaPointer(rest)) return unsupported;
      const pointer = decodeMediaPointer(rest);
      return pointer && { type: "media", pointer };
    }
    case BODY_OPEN:
      return rest.length === 0 ? { type: "open" } : null;
    case BODY_GROUP: {
      const group = decodeGroup(rest);
      if (group === "newer") return unsupported;
      return group && { type: "group", group };
    }
    default:
      return unsupported;
  }
}
