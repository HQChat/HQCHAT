/**
 * The pointer that names a media blob inside a ratchet message, as
 * `core/hqchat-protocol/src/media.rs` writes and reads it. Only the pointer:
 * sealing and opening blobs is the core's alone.
 *
 *   u8(1) ‖ u8(kind) ‖ blob id (32) ‖ secret (32) ‖ hash (32) ‖ u64(blob length)
 *     ‖ u32(segments) ‖ delete token (32) ‖ u32(width) ‖ u32(height)
 *     ‖ u32(duration ms) ‖ u16(len) ‖ preview ‖ u8(len) ‖ name
 *
 * A reader refuses a length and segment count no blob has, a dimension, a
 * preview or a name out of range, a name that could disguise itself, and
 * bytes left over. A pointer of another version, or of a kind this version
 * does not know, is from a later version and is kept unread.
 */

import { isBytes, isU32, Reader, reading, u16, u32, u64, utf8, utf8Bytes } from "./wire";

export const MAX_PREVIEW_BYTES = 8 * 1024;
export const MAX_NAME_BYTES = 255;
export const MAX_DIMENSION = 16_384;

const POINTER_VERSION = 1;
const SEGMENT_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const HEADER_BYTES = 45;
const LENGTH_BYTES = 8;
const MAX_CONTENT_BYTES = 256 * 1024 * 1024;

const KINDS = ["image", "video", "audio", "document", "text"] as const;
export type MediaKind = (typeof KINDS)[number];

export interface MediaPointer {
  kind: MediaKind;
  blobId: Buffer;
  secret: Buffer;
  hash: Buffer;
  blobLen: bigint;
  segments: number;
  deleteToken: Buffer;
  width: number;
  height: number;
  durationMs: number;
  preview: Buffer;
  name: string;
}

/** `len` rounded up by Padmé; `len` is below 2^30. */
export function padme(len: number): number {
  if (len < 2) return len;
  const e = 31 - Math.clz32(len);
  const lastBits = e - (31 - Math.clz32(e) + 1);
  const mask = 2 ** lastBits - 1;
  return (len + mask) & ~mask;
}

const LARGEST_STREAM = padme(LENGTH_BYTES + MAX_CONTENT_BYTES);

/** The blob length and segment count of a sealed file of `contentLen` bytes. */
export function blobLayout(contentLen: number): { blobLen: bigint; segments: number } {
  const stream = padme(LENGTH_BYTES + contentLen);
  const segments = Math.ceil(stream / SEGMENT_BYTES);
  return { blobLen: BigInt(HEADER_BYTES + stream + segments * TAG_BYTES), segments };
}

/** Whether some sealed blob has this length and this many segments. */
function layoutExists(blobLen: bigint, segments: number): boolean {
  const streamLen = blobLen - BigInt(HEADER_BYTES) - BigInt(segments) * BigInt(TAG_BYTES);
  if (streamLen < BigInt(LENGTH_BYTES) || streamLen > BigInt(LARGEST_STREAM)) return false;
  const stream = Number(streamLen);
  return padme(stream) === stream && Math.ceil(stream / SEGMENT_BYTES) === segments;
}

/** Whether `name` is safe to show as it is, whatever it names: no control
 *  characters, and no bidirectional marks, embeddings, overrides or isolates
 *  that could make it read as something else. */
export function safeToDisplay(name: string): boolean {
  for (const ch of name) {
    const c = ch.codePointAt(0) ?? 0;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return false;
    if (c === 0x061c || c === 0x200e || c === 0x200f) return false;
    if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return false;
  }
  return true;
}

/** Whether `name` may be shown as a file name: safe to display, and no path
 *  separators, which in a file name could point somewhere else. */
function nameAllowed(name: string): boolean {
  return safeToDisplay(name) && !name.includes("/") && !name.includes("\\");
}

export function encodeMediaPointer(p: MediaPointer): Buffer | null {
  const kind = KINDS.indexOf(p.kind);
  if (kind < 0) return null;
  if (!isBytes(p.blobId, 32) || !isBytes(p.secret, 32) || !isBytes(p.hash, 32) || !isBytes(p.deleteToken, 32)) {
    return null;
  }
  if (typeof p.blobLen !== "bigint" || p.blobLen < 0n || p.blobLen > 0xffffffffffffffffn) return null;
  if (!isU32(p.segments) || !isU32(p.width) || !isU32(p.height) || !isU32(p.durationMs)) return null;
  if (!layoutExists(p.blobLen, p.segments)) return null;
  if (p.width > MAX_DIMENSION || p.height > MAX_DIMENSION) return null;
  if (!Buffer.isBuffer(p.preview) || p.preview.length > MAX_PREVIEW_BYTES) return null;
  const name = utf8Bytes(p.name);
  if (!name || name.length > MAX_NAME_BYTES || !nameAllowed(p.name)) return null;
  return Buffer.concat([
    Buffer.from([POINTER_VERSION, kind + 1]),
    p.blobId,
    p.secret,
    p.hash,
    u64(p.blobLen),
    u32(p.segments),
    p.deleteToken,
    u32(p.width),
    u32(p.height),
    u32(p.durationMs),
    u16(p.preview.length),
    p.preview,
    Buffer.from([name.length]),
    name,
  ]);
}

/** Whether `bytes` start like a pointer from a later version. */
export function isNewerMediaPointer(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  if (bytes[0] !== POINTER_VERSION) return true;
  if (bytes.length === 1) return false;
  return KINDS[(bytes[1] ?? 0) - 1] === undefined;
}

export function decodeMediaPointer(bytes: Buffer): MediaPointer | null {
  return reading(() => {
    const r = new Reader(bytes);
    if (r.u8() !== POINTER_VERSION) return null;
    const kind = KINDS[r.u8() - 1];
    if (!kind) return null;
    const blobId = r.take(32);
    const secret = r.take(32);
    const hash = r.take(32);
    const blobLen = r.u64();
    const segments = r.u32();
    if (!layoutExists(blobLen, segments)) return null;
    const deleteToken = r.take(32);
    const width = r.u32();
    const height = r.u32();
    if (width > MAX_DIMENSION || height > MAX_DIMENSION) return null;
    const durationMs = r.u32();
    const previewLen = r.u16();
    if (previewLen > MAX_PREVIEW_BYTES) return null;
    const preview = r.take(previewLen);
    const name = utf8(r.take(r.u8()));
    if (name === null || !nameAllowed(name)) return null;
    if (r.remaining !== 0) return null;
    return { kind, blobId, secret, hash, blobLen, segments, deleteToken, width, height, durationMs, preview, name };
  });
}
