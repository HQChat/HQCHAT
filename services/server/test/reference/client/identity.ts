import * as crypto from "node:crypto";
import { HQC_CONSTANTS, HqcWrapper, prekeyLeaves } from "../protocol/hqc";
import { type IdentityRecord, peerIdOfRecordFields } from "../protocol/identity";
import {
  buildSchedule,
  chainKey,
  chainStep,
  leaf,
  PREKEY_COUNT,
  path,
  root,
  seededChain,
  tree,
} from "../protocol/prekey-schedule";

/** A KEM key pair from a 32-byte seed: HQC in every real client. */
export type KeypairFromSeed = (seed: Buffer) => { pk: Buffer; sk: Buffer };

/** Where a reference identity's prekey schedule starts, as the bot's and the sims' does. */
export const REFERENCE_EPOCH = 1_789_603_200;

/**
 * A client's long-term HQC identity, its prekey schedule and the id it is
 * known by: the digest of the record (pk, root, epoch).
 */
export interface Identity {
  pk: Buffer;
  sk: Buffer;
  pkHex: string;
  id: string;
  /** c_0 of the prekey chain. */
  chain: Buffer;
  /** When period 0 starts, Unix seconds. */
  epoch: number;
  prekeyRoot: Buffer;
  /** Every level of the prekey tree, leaves first. */
  tree: Buffer[][];
  /** How the identity and its prekeys derive from seeds. */
  keypairFromSeed: KeypairFromSeed;
}

/** Trees by c_0: building one takes 512 HQC key generations. */
const trees = new Map<string, Buffer[][]>();

function treeOf(c0: Buffer): Buffer[][] {
  const key = c0.toString("hex");
  const known = trees.get(key);
  if (known) return known;
  const bytes = prekeyLeaves(c0);
  const leaves = Array.from({ length: PREKEY_COUNT }, (_, i) => bytes.subarray(i * 32, (i + 1) * 32));
  // The core built the leaves; the first is checked here against this file's own rule.
  const first = leaf(0, HqcWrapper.keypairFromSeed(chainKey(c0)).pk);
  if (!first?.equals(leaves[0] ?? Buffer.alloc(0))) throw new Error("the core's prekey leaves are not this schedule's");
  const built = tree(leaves);
  trees.set(key, built);
  return built;
}

/**
 * The identity a 32-byte seed derives, with the seeded prekey chain the core
 * gives the bot and the sims: the same seed and epoch name the same id there.
 * A test that runs another KEM passes its `keypairFromSeed`.
 */
export function identityFromSeed(
  seed: Buffer,
  opts: { epoch?: number; keypairFromSeed?: KeypairFromSeed } = {},
): Identity {
  const { epoch = REFERENCE_EPOCH, keypairFromSeed } = opts;
  const derive = keypairFromSeed ?? ((s: Buffer) => HqcWrapper.keypairFromSeed(s));
  const { pk, sk } = derive(seed);
  const chain = seededChain(seed);
  const levels = keypairFromSeed ? buildSchedule(chain, keypairFromSeed) : treeOf(chain);
  const prekeyRoot = root(levels);
  return {
    pk,
    sk,
    pkHex: pk.toString("hex"),
    id: peerIdOfRecordFields(pk, prekeyRoot, epoch),
    chain,
    epoch,
    prekeyRoot,
    tree: levels,
    keypairFromSeed: derive,
  };
}

/** The record an identity's id is the digest of, as the server stores it. */
export function recordOf(identity: Identity): IdentityRecord {
  return { publicKey: identity.pkHex, prekeyRoot: identity.prekeyRoot.toString("hex"), epoch: identity.epoch };
}

/** Period `index`'s medium-term key pair, from the chain. */
export function mediumKeyPair(identity: Identity, index: number): { pk: Buffer; sk: Buffer } {
  if (!Number.isInteger(index) || index < 0 || index >= PREKEY_COUNT) throw new Error("index past the schedule");
  let c = identity.chain;
  for (let i = 0; i < index; i++) c = chainStep(c);
  return identity.keypairFromSeed(chainKey(c));
}

/** What `POST /prekeys` carries for period `index`: the public key and its path to the root. */
export function publishedPrekey(identity: Identity, index: number): { index: number; prekey: string; path: string[] } {
  return {
    index,
    prekey: mediumKeyPair(identity, index).pk.toString("hex"),
    path: path(identity.tree, index).map((h) => h.toString("hex")),
  };
}

/** A fresh random seed. */
export function newSeed(): Buffer {
  return crypto.randomBytes(HQC_CONSTANTS.SEED_BYTES);
}
