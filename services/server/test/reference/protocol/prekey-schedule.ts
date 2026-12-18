import * as crypto from "node:crypto";

/**
 * The hash-committed medium-term prekey schedule (protocol v3), the reference
 * for core/hqchat-protocol/src/prekey_schedule.rs.
 *
 *   c_0     = 32 random bytes, never derived from the identity key
 *   k_i     = KDF(c_i, "hqchat/v3/prekey/key")    (mtPk_i, mtSk_i) = keypairFromSeed(k_i)
 *   c_(i+1) = KDF(c_i, "hqchat/v3/prekey/next")
 *   leaf_i  = H("hqchat/v3/prekey/leaf" ‖ u32(i) ‖ mtPk_i)
 *   node    = H("hqchat/v3/prekey/node" ‖ left ‖ right)
 *
 * KDF is HKDF-SHA256 with salt "salt" and a 32-byte output, H is SHA-256.
 * Times are Unix seconds.
 */

export const PREKEY_PERIOD_SECONDS = 604_800;
export const PREKEY_TREE_DEPTH = 9;
export const PREKEY_COUNT = 512;
export const PREKEY_GRACE_SECONDS = 86_400;
export const PREKEY_SKEW_SECONDS = 3_600;
export const PREKEY_PUBLISH_AHEAD = 4;
export const PROTOCOL_REVISION = "hqchat-3";

const PUBLIC_KEY_BYTES = 7237;

function sha256(...parts: Uint8Array[]): Buffer {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

/** The core's hkdf_sha256(b"salt", ikm, info) with a 32-byte output. */
export function kdf(ikm: Buffer, info: string): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", ikm, Buffer.from("salt"), Buffer.from(info), 32));
}

/** k_i: the seed of period i's key pair. */
export function chainKey(c: Buffer): Buffer {
  return kdf(c, "hqchat/v3/prekey/key");
}

/** c_(i+1). */
export function chainStep(c: Buffer): Buffer {
  return kdf(c, "hqchat/v3/prekey/next");
}

/** c_0 for a seeded identity (the bot, the sims). */
export function seededChain(seed: Buffer): Buffer {
  return kdf(seed, "hqchat/v3/prekey/chain");
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

/** leaf_i, or null for an index past the schedule or a key of the wrong size. */
export function leaf(index: number, publicKey: Buffer): Buffer | null {
  if (!Number.isInteger(index) || index < 0 || index >= PREKEY_COUNT) return null;
  if (publicKey.length !== PUBLIC_KEY_BYTES) return null;
  return sha256(Buffer.from("hqchat/v3/prekey/leaf"), u32(index), publicKey);
}

export function node(left: Buffer, right: Buffer): Buffer {
  return sha256(Buffer.from("hqchat/v3/prekey/node"), left, right);
}

function at<T>(xs: readonly T[] | undefined, i: number): T {
  const x = xs?.[i];
  if (x === undefined) throw new Error(`no element ${i}`);
  return x;
}

/** Every level, leaves first; the last level holds the root alone. */
export function tree(leaves: Buffer[]): Buffer[][] {
  if (leaves.length !== PREKEY_COUNT) throw new Error("a prekey tree has 512 leaves");
  const levels = [leaves];
  let cur = leaves;
  while (cur.length > 1) {
    const next: Buffer[] = [];
    for (let j = 0; j < cur.length; j += 2) next.push(node(at(cur, j), at(cur, j + 1)));
    levels.push(next);
    cur = next;
  }
  return levels;
}

export function root(levels: Buffer[][]): Buffer {
  return at(at(levels, PREKEY_TREE_DEPTH), 0);
}

/** The nine siblings of leaf i, leaf level first. */
export function path(levels: Buffer[][], index: number): Buffer[] {
  if (!Number.isInteger(index) || index < 0 || index >= PREKEY_COUNT) throw new Error("index past the schedule");
  return Array.from({ length: PREKEY_TREE_DEPTH }, (_, d) => at(at(levels, d), (index >> d) ^ 1));
}

/** Whether publicKey is the prekey at index under root. Refuses bad lengths. */
export function verify(index: number, publicKey: Buffer, proof: Buffer[], committed: Buffer): boolean {
  if (proof.length !== PREKEY_TREE_DEPTH || proof.some((s) => s.length !== 32) || committed.length !== 32) return false;
  let h = leaf(index, publicKey);
  if (!h) return false;
  proof.forEach((sibling, d) => {
    if (h) h = ((index >> d) & 1) === 0 ? node(h, sibling) : node(sibling, h);
  });
  return crypto.timingSafeEqual(h, committed);
}

export function epochFor(createdAt: number): number {
  return createdAt - (createdAt % PREKEY_PERIOD_SECONDS);
}

export function epochIsAligned(epoch: number): boolean {
  return Number.isSafeInteger(epoch) && epoch >= 0 && epoch % PREKEY_PERIOD_SECONDS === 0;
}

/** The period t falls in, or null before the epoch. */
export function period(epoch: number, t: number): number | null {
  return t < epoch ? null : Math.floor((t - epoch) / PREKEY_PERIOD_SECONDS);
}

export function start(epoch: number, index: number): number {
  return epoch + index * PREKEY_PERIOD_SECONDS;
}

export function graceEnd(epoch: number, index: number): number {
  return start(epoch, index + 1) + PREKEY_GRACE_SECONDS;
}

/** Whether an initiator may encapsulate to period index at t on its own clock. */
export function live(epoch: number, index: number, t: number): boolean {
  if (!Number.isInteger(index) || index < 0 || index >= PREKEY_COUNT) return false;
  return start(epoch, index) - PREKEY_SKEW_SECONDS <= t && t < start(epoch, index + 1) + PREKEY_SKEW_SECONDS;
}

/** Whether an unanswered init to period index is to be rebuilt on a current prekey. */
export function initExpired(epoch: number, index: number, t: number): boolean {
  return t >= graceEnd(epoch, index) - PREKEY_SKEW_SECONDS;
}

/**
 * The whole schedule from c_0: every level of the tree. `keypairFromSeed` is
 * HQC (the core's addon in this suite); each public key is hashed into its
 * leaf and dropped.
 */
export function buildSchedule(c0: Buffer, keypairFromSeed: (seed: Buffer) => { pk: Buffer }): Buffer[][] {
  const leaves: Buffer[] = [];
  let c = c0;
  for (let i = 0; i < PREKEY_COUNT; i++) {
    const l = leaf(i, keypairFromSeed(chainKey(c)).pk);
    if (!l) throw new Error("HQC returned a public key of the wrong size");
    leaves.push(l);
    c = chainStep(c);
  }
  return tree(leaves);
}
