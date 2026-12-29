/**
 * hqh/1 framing, the hide carrier (docs/architecture/hide-transport.md): the
 * reference the Rust port (core/hqchat-protocol/src/hide.rs) is checked
 * against, through test/helpers/hide-vectors.json.
 *
 * Here: the opening's two payloads and two bodies, sealed chunks with explicit
 * numbers, the replay window, records, and filling a body to an exact size.
 * Not here: the byte stream with its acknowledgements, the session table, and
 * when or how large a body is.
 *
 * ```text
 * opening request   version (1) | key id (1) | u16 length | msg1 | tail
 * opening answer    u16 length | msg2 | area
 * session request   session id (16) | area
 * session answer    area
 *
 * area              chunks | tail
 * chunk             n (u64) | length (u24) | ciphertext (tag included)
 * ```
 */

import * as crypto from "node:crypto";
import { type CipherState, DH_LEN, frame, msg1Length, NoiseError, TAG_LEN } from "./noise";

export const HQH_VERSION = 1;
export const HQH_PROLOGUE_LABEL = "hqchat-hide/1";
export const SESSION_ID_LEN = 16;
/** A chunk's header: its number and the length of its ciphertext. */
export const CHUNK_HEADER_LEN = 11;
/** The smallest chunk: a header and the tag of an empty plaintext. */
export const MIN_CHUNK_LEN = CHUNK_HEADER_LEN + TAG_LEN;
/** The largest ciphertext a `u24` length describes. */
export const MAX_CHUNK_CIPHERTEXT = 0xffffff;
/** How many chunk numbers, ending at the highest opened, are remembered. */
export const REPLAY_WINDOW = 4096n;
/** The largest MQTT CONNECT an opening carries. */
export const MAX_CONNECT = 4096;
/** The most stream bytes one data record carries. */
export const MAX_DATA = 0xffff;
/** msg2 with the session id as its payload. */
export const MSG2_LEN = DH_LEN + SESSION_ID_LEN + TAG_LEN;
/** What comes before the area in an opening's answer. */
export const OPENING_ANSWER_HEAD = 2 + MSG2_LEN;

const MAX_U64 = (1n << 64n) - 1n;

// --- The opening ----------------------------------------------------------------

/** msg1's payload: the size of the answer the client wants, then the CONNECT. */
export function openingPayload(want: number, connect: Buffer): Buffer {
  if (!Number.isInteger(want) || want < 0 || want > 0xffffffff) throw new NoiseError("want does not fit a u32");
  if (connect.length > MAX_CONNECT) throw new NoiseError("CONNECT too large");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(want, 0);
  return Buffer.concat([head, connect]);
}

export function readOpeningPayload(payload: Buffer): { want: number; connect: Buffer } {
  if (payload.length < 4) throw new NoiseError("opening payload too short");
  if (payload.length > 4 + MAX_CONNECT) throw new NoiseError("CONNECT too large");
  return { want: payload.readUInt32BE(0), connect: payload.subarray(4) };
}

/** The opening request's body, exactly `size` bytes; `tail` is injectable for vectors only. */
export function openingRequest(keyId: number, msg1: Buffer, size: number, tail?: Buffer): Buffer {
  const head = Buffer.concat([Buffer.from([HQH_VERSION, keyId]), frame(msg1)]);
  if (size < head.length) throw new NoiseError("the body is smaller than the first message");
  return Buffer.concat([head, tailOf(size - head.length, tail)]);
}

/** Refuses, before any cryptography, a body that cannot hold a first message. */
export function readOpeningRequest(body: Buffer): { keyId: number; msg1: Buffer } {
  if (body.length < 4) throw new NoiseError("opening too short");
  if (body[0] !== HQH_VERSION) throw new NoiseError("unknown version");
  const length = body.readUInt16BE(2);
  if (length < msg1Length(4) || length > msg1Length(4 + MAX_CONNECT)) {
    throw new NoiseError("not the length of a first message");
  }
  if (body.length < 4 + length) throw new NoiseError("opening too short");
  return { keyId: body.readUInt8(1), msg1: body.subarray(4, 4 + length) };
}

export function openingAnswer(msg2: Buffer, area: Buffer): Buffer {
  return Buffer.concat([frame(msg2), area]);
}

export function readOpeningAnswer(body: Buffer): { msg2: Buffer; area: Buffer } {
  if (body.length < 2) throw new NoiseError("opening answer too short");
  const length = body.readUInt16BE(0);
  if (body.length < 2 + length) throw new NoiseError("opening answer too short");
  return { msg2: body.subarray(2, 2 + length), area: body.subarray(2 + length) };
}

export function sessionRequest(id: Buffer, area: Buffer): Buffer {
  if (id.length !== SESSION_ID_LEN) throw new NoiseError("a session id is 16 bytes");
  return Buffer.concat([id, area]);
}

/** The id a body opens with and the area after it; null for a body too short to carry one. */
export function readSessionRequest(body: Buffer): { id: Buffer; area: Buffer } | null {
  if (body.length < SESSION_ID_LEN) return null;
  return { id: body.subarray(0, SESSION_ID_LEN), area: body.subarray(SESSION_ID_LEN) };
}

function tailOf(length: number, given?: Buffer): Buffer {
  if (given === undefined) return crypto.randomBytes(length);
  if (given.length !== length) throw new NoiseError("a tail of the wrong size");
  return given;
}

// --- Records --------------------------------------------------------------------

export type HideRecord =
  | { type: "ack"; received: bigint }
  | { type: "data"; offset: bigint; bytes: Buffer }
  | { type: "answer"; want: number; hold: number }
  | { type: "lost"; request: bigint }
  | { type: "close"; reason: number };

const FILLER = 0x00;
const ACK = 0x01;
const DATA = 0x02;
const ANSWER = 0x03;
const LOST = 0x04;
const CLOSE = 0x05;

function u64(n: bigint): Buffer {
  if (n < 0n || n > MAX_U64) throw new NoiseError("a field does not fit a u64");
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(n, 0);
  return b;
}

function u8(n: number, what: string): number {
  if (!Number.isInteger(n) || n < 0 || n > 0xff) throw new NoiseError(`${what} does not fit a byte`);
  return n;
}

/** The records one after the other, with no filler. */
export function encodeRecords(records: HideRecord[]): Buffer {
  const out: Buffer[] = [];
  for (const r of records) {
    switch (r.type) {
      case "ack":
        out.push(Buffer.from([ACK]), u64(r.received));
        break;
      case "data": {
        if (r.bytes.length > MAX_DATA) throw new NoiseError("a data record carries at most 65535 bytes");
        const length = Buffer.alloc(2);
        length.writeUInt16BE(r.bytes.length, 0);
        out.push(Buffer.from([DATA]), u64(r.offset), length, r.bytes);
        break;
      }
      case "answer": {
        if (!Number.isInteger(r.want) || r.want < 0 || r.want > 0xffffffff) {
          throw new NoiseError("want does not fit a u32");
        }
        const want = Buffer.alloc(4);
        want.writeUInt32BE(r.want, 0);
        out.push(Buffer.from([ANSWER]), want, Buffer.from([u8(r.hold, "hold")]));
        break;
      }
      case "lost":
        out.push(Buffer.from([LOST]), u64(r.request));
        break;
      case "close":
        out.push(Buffer.from([CLOSE, u8(r.reason, "reason")]));
        break;
    }
  }
  return Buffer.concat(out);
}

/**
 * The records of a chunk's plaintext. Filler, or a type this version does not
 * know, ends the chunk. A known record cut short by the end of the chunk is an
 * error: the chunk was sealed by the peer, so the peer is broken.
 */
export function readRecords(plaintext: Buffer): HideRecord[] {
  const out: HideRecord[] = [];
  let at = 0;
  const take = (n: number): Buffer => {
    if (at + n > plaintext.length) throw new NoiseError("a record runs past its chunk");
    at += n;
    return plaintext.subarray(at - n, at);
  };
  while (at < plaintext.length) {
    const type = take(1).readUInt8(0);
    if (type === ACK) out.push({ type: "ack", received: take(8).readBigUInt64BE(0) });
    else if (type === DATA) {
      const offset = take(8).readBigUInt64BE(0);
      const length = take(2).readUInt16BE(0);
      out.push({ type: "data", offset, bytes: take(length) });
    } else if (type === ANSWER) out.push({ type: "answer", want: take(4).readUInt32BE(0), hold: take(1).readUInt8(0) });
    else if (type === LOST) out.push({ type: "lost", request: take(8).readBigUInt64BE(0) });
    else if (type === CLOSE) out.push({ type: "close", reason: take(1).readUInt8(0) });
    else break;
  }
  return out;
}

// --- The replay window ------------------------------------------------------------

/**
 * Which chunk numbers have been opened: the highest, and the 4095 below it.
 * A number below those is refused, whether or not it was ever seen.
 */
export class ReplayWindow {
  private highest: bigint | null = null;
  private seen = new Set<bigint>();

  /** Whether `n` has not been opened and is not below the window. */
  fresh(n: bigint): boolean {
    if (this.highest === null || n > this.highest) return true;
    if (this.highest - n >= REPLAY_WINDOW) return false;
    return !this.seen.has(n);
  }

  /** Records `n` as opened. Call it only for a chunk that opened. */
  mark(n: bigint): void {
    if (this.highest === null || n > this.highest) {
      this.highest = n;
      for (const old of this.seen) if (n - old >= REPLAY_WINDOW) this.seen.delete(old);
    }
    this.seen.add(n);
  }
}

// --- Chunks ---------------------------------------------------------------------

function chunkHeader(n: bigint, ciphertextLength: number): Buffer {
  const h = Buffer.alloc(CHUNK_HEADER_LEN);
  h.writeBigUInt64BE(n, 0);
  h.writeUIntBE(ciphertextLength, 8, 3);
  return h;
}

/** One end of a session after the opening: seals what it sends, opens what it receives. */
export class HideSession {
  private next = 0n;
  private window = new ReplayWindow();

  constructor(
    private send: CipherState,
    private recv: CipherState,
    readonly id: Buffer,
  ) {
    if (id.length !== SESSION_ID_LEN) throw new NoiseError("a session id is 16 bytes");
  }

  /**
   * An area of exactly `room` bytes: one chunk carrying `records`, filled to
   * the room with a filler record. Room past the largest chunk is tail, random
   * unless `tail` pins it for vectors.
   */
  seal(records: HideRecord[], room: number, tail?: Buffer): { n: bigint; bytes: Buffer } {
    const plain = encodeRecords(records);
    const chunkRoom = Math.min(room, CHUNK_HEADER_LEN + MAX_CHUNK_CIPHERTEXT);
    const space = chunkRoom - MIN_CHUNK_LEN;
    if (space < plain.length) throw new NoiseError("the records do not fit the body");
    // Filler is type 0x00 and then any bytes: zeros are both.
    const filled = Buffer.concat([plain, Buffer.alloc(space - plain.length, FILLER)]);
    const outside = tailOf(room - chunkRoom, tail ?? (room === chunkRoom ? Buffer.alloc(0) : undefined));
    const n = this.next;
    const header = chunkHeader(n, space + TAG_LEN);
    const ciphertext = this.send.sealAt(n, Buffer.concat([this.id, header]), filled);
    this.next = n + 1n;
    return { n, bytes: Buffer.concat([header, ciphertext, outside]) };
  }

  /**
   * The chunks of an area that open, in the order they come. Reading stops at
   * the first thing that is not a chunk of this session, seen for the first
   * time: what remains is tail.
   */
  open(area: Buffer): Array<{ n: bigint; plaintext: Buffer }> {
    const out: Array<{ n: bigint; plaintext: Buffer }> = [];
    let at = 0;
    while (area.length - at >= MIN_CHUNK_LEN) {
      const header = area.subarray(at, at + CHUNK_HEADER_LEN);
      const n = header.readBigUInt64BE(0);
      const length = header.readUIntBE(8, 3);
      const end = at + CHUNK_HEADER_LEN + length;
      if (end > area.length || !this.window.fresh(n)) break;
      let plaintext: Buffer;
      try {
        plaintext = this.recv.openAt(n, Buffer.concat([this.id, header]), area.subarray(at + CHUNK_HEADER_LEN, end));
      } catch {
        break;
      }
      this.window.mark(n);
      out.push({ n, plaintext });
      at = end;
    }
    return out;
  }

  /** Test hook: jump the chunk number, to reach the window's edges and the reserved number. */
  __setNextForTesting(n: bigint): void {
    this.next = n;
  }
}
