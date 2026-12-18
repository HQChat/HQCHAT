import * as crypto from "node:crypto";

/**
 * Client identifiers: `id = sha256(lowercase hex of the HQC public key)`, 64
 * lowercase hex characters. Everything that names a client (MQTT client id,
 * topics, the friend graph, routes) uses the id; the 7237-byte key is kept only
 * where key material is needed.
 *
 * An id is a commitment to its key: `keyMatchesId` proves a received key is the
 * one an id names. An id is a name, never an authenticator: anyone holding the
 * public key can compute it.
 */

/** Length of an id in hex characters. */
export const PEER_ID_LENGTH = 64;

/** Matches an id exactly: 64 lowercase hex characters. */
export const PEER_ID_RE = /^[0-9a-f]{64}$/;

/** The id of a public key, given as hex in either case. */
export function peerId(publicKeyHex: string): string {
  return crypto.createHash("sha256").update(publicKeyHex.toLowerCase(), "utf8").digest("hex");
}

/** Whether `value` has the shape of an id. */
export function isPeerId(value: unknown): value is string {
  return typeof value === "string" && PEER_ID_RE.test(value);
}

/** Whether `publicKeyHex` is the key `id` names. A key that fails must be refused, never pinned. */
export function keyMatchesId(publicKeyHex: string, id: string): boolean {
  return peerId(publicKeyHex) === id.toLowerCase();
}

/**
 * Protocol v3 names a client by its identity record:
 *
 *   record = pk (7237) ‖ prekeyRoot (32) ‖ u64(epoch)      7,277 bytes
 *   id     = sha256("hqchat/v3/id" ‖ record)
 *
 * so the id commits to the identity key and to every weekly prekey of its
 * schedule (prekey-schedule.ts). The v2 rule above stays until the switch.
 */
export interface IdentityRecord {
  /** The HQC identity key, hex. */
  publicKey: string;
  /** The root of the prekey tree, hex. */
  prekeyRoot: string;
  /** Unix seconds at which period 0 starts. */
  epoch: number;
}

export const IDENTITY_RECORD_BYTES = 7237 + 32 + 8;
const PREKEY_PERIOD_SECONDS = 604_800;
const HEX_RE = /^[0-9a-f]*$/;

/**
 * The v3 id digest over fields as a frame carries them, before their sizes
 * are checked: a key of the wrong size cannot reach a real id without a
 * SHA-256 preimage. `epoch` must already be a safe integer.
 */
export function peerIdOfRecordFields(publicKey: Buffer, prekeyRoot: Buffer, epoch: number): string {
  const e = Buffer.alloc(8);
  e.writeBigUInt64BE(BigInt(epoch));
  return crypto
    .createHash("sha256")
    .update("hqchat/v3/id")
    .update(publicKey)
    .update(prekeyRoot)
    .update(e)
    .digest("hex");
}

/** The record's 7,277 bytes, or null when a field has the wrong size or the epoch does not start a period. */
export function encodeRecord(r: IdentityRecord): Buffer | null {
  if (!HEX_RE.test(r.publicKey) || !HEX_RE.test(r.prekeyRoot)) return null;
  if (r.publicKey.length !== 7237 * 2 || r.prekeyRoot.length !== 64) return null;
  if (!Number.isSafeInteger(r.epoch) || r.epoch < 0 || r.epoch % PREKEY_PERIOD_SECONDS !== 0) return null;
  const epoch = Buffer.alloc(8);
  epoch.writeBigUInt64BE(BigInt(r.epoch));
  return Buffer.concat([Buffer.from(r.publicKey, "hex"), Buffer.from(r.prekeyRoot, "hex"), epoch]);
}

/** The v3 id of a record, or null for an invalid record. */
export function peerIdOfRecord(r: IdentityRecord): string | null {
  const bytes = encodeRecord(r);
  if (!bytes) return null;
  return crypto.createHash("sha256").update("hqchat/v3/id").update(bytes).digest("hex");
}

/** Whether a record is valid and names `id`. A record that fails must be refused, never pinned. */
export function recordMatchesId(r: IdentityRecord, id: string): boolean {
  return peerIdOfRecord(r) === id;
}
