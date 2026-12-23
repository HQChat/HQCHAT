/**
 * Checked reading of wire bytes, as `core/hqchat-protocol/src/wire.rs` reads
 * them: a read past the end stops the whole decode, and nothing is indexed
 * by a length the bytes themselves supplied.
 */

class Short extends Error {}

/** A cursor over untrusted bytes. Use inside [`reading`]. */
export class Reader {
  private at = 0;

  constructor(private readonly bytes: Buffer) {}

  /** The next `n` bytes. */
  take(n: number): Buffer {
    if (!Number.isInteger(n) || n < 0 || n > this.bytes.length - this.at) throw new Short();
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }

  u8(): number {
    return this.take(1).readUInt8(0);
  }

  u16(): number {
    return this.take(2).readUInt16BE(0);
  }

  u32(): number {
    return this.take(4).readUInt32BE(0);
  }

  u64(): bigint {
    return this.take(8).readBigUInt64BE(0);
  }

  /** How many bytes are left. */
  get remaining(): number {
    return this.bytes.length - this.at;
  }

  /** The bytes not read yet, which are then read. */
  rest(): Buffer {
    return this.take(this.remaining);
  }
}

/** Runs a decoder; a read past the end makes it `null`. */
export function reading<T>(decode: () => T | null): T | null {
  try {
    return decode();
  } catch (e) {
    if (e instanceof Short) return null;
    throw e;
  }
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `bytes` as text, or `null` when they are not well-formed UTF-8. */
export function utf8(bytes: Buffer): string | null {
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return null;
  }
}

/** `text` as UTF-8, or `null` for a string with a lone surrogate, which has none. */
export function utf8Bytes(text: string): Buffer | null {
  if (typeof text !== "string") return null;
  const bytes = Buffer.from(text, "utf8");
  return utf8(bytes) === text ? bytes : null;
}

export function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

export function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

export function u64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(n);
  return b;
}

/** Whether `n` fits a `u32`. */
export function isU32(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
}

/** Whether `b` is exactly `n` bytes. */
export function isBytes(b: unknown, n: number): b is Buffer {
  return Buffer.isBuffer(b) && b.length === n;
}
