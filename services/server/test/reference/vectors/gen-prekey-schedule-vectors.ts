/**
 * Prints test/helpers/prekey-schedule-vectors.json: one known-answer schedule
 * from a fixed chain seed (protocol v3), with the values the Rust and
 * TypeScript suites must both reproduce. HQC is the core's addon, built on the
 * pinned C reference.
 *
 *   npx tsx test/reference/vectors/gen-prekey-schedule-vectors.ts > test/helpers/prekey-schedule-vectors.json
 */

import * as crypto from "node:crypto";
import { HqcWrapper } from "../protocol/hqc";
import {
  buildSchedule,
  chainKey,
  chainStep,
  PREKEY_COUNT,
  PREKEY_PERIOD_SECONDS,
  PREKEY_TREE_DEPTH,
  path,
  root,
} from "../protocol/prekey-schedule";

const hex = (b: Buffer) => b.toString("hex");
const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest();

const identitySeed = Buffer.from(Array.from({ length: 32 }, (_, i) => 0x20 + i));
const c0 = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const epoch = 2940 * PREKEY_PERIOD_SECONDS;

const levels = buildSchedule(c0, (seed) => HqcWrapper.keypairFromSeed(seed));
const leafAt = (i: number): Buffer => {
  const l = levels[0]?.[i];
  if (!l) throw new Error(`no leaf ${i}`);
  return l;
};
const identityPk = HqcWrapper.keypairFromSeed(identitySeed).pk;
const mtPk0 = HqcWrapper.keypairFromSeed(chainKey(c0)).pk;

console.log(
  JSON.stringify(
    {
      _comment:
        "Protocol v3 prekey schedule: chain, leaves, root and a path. Regenerate with test/reference/vectors/gen-prekey-schedule-vectors.ts.",
      version: 1,
      periodSeconds: PREKEY_PERIOD_SECONDS,
      treeDepth: PREKEY_TREE_DEPTH,
      prekeys: PREKEY_COUNT,
      schedule: {
        identitySeed: hex(identitySeed),
        c0: hex(c0),
        epoch,
        k0: hex(chainKey(c0)),
        c1: hex(chainStep(c0)),
        identityPkSha256: hex(sha256(identityPk)),
        mtPk0Sha256: hex(sha256(mtPk0)),
        leaves: { "0": hex(leafAt(0)), "5": hex(leafAt(5)), "511": hex(leafAt(511)) },
        root: hex(root(levels)),
        path5: path(levels, 5).map(hex),
      },
    },
    null,
    2,
  ),
);
