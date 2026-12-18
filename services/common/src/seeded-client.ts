/**
 * A client on the core whose identity derives from a 32-byte seed: the helper
 * bot's (services/bot) and each sim's (services/server/src/sim). It lives
 * here, not with the bot, so the server's sim node shares it without taking
 * the bot's package and dependencies.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { core } from "./core";
import { CoreClient, type CoreClientOptions } from "./core-client";
import { logger } from "./logger";

/** The identity seed: `given` (BOT_SEED for the bot), else the one saved in `dir`, else a new one saved there. */
export function loadSeed(dir: string, given: string | null = process.env.BOT_SEED || null): Buffer {
  if (given) return Buffer.from(given.trim(), "hex");
  const file = path.join(dir, "seed");
  try {
    return Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  fs.mkdirSync(dir, { recursive: true });
  const seed = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, seed.toString("hex"), { mode: 0o600, flag: "wx" });
    return seed;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
  }
}

/**
 * Where a seeded identity's prekey schedule starts (Unix seconds, a week
 * boundary): its id commits to it, so it is fixed, and the schedule's 512
 * weeks run from here.
 */
export const SEEDED_EPOCH = 1_789_603_200;

/** The id a seed derives: what the server's BOT_ID (or SIM_SEEDS) names. */
export function idOfSeed(seed: Buffer): string {
  return core.seededPeerId(seed, SEEDED_EPOCH);
}

/** The HQC and protocol revisions a profile is built on, as `dir/hqc-revision` records them. */
export function profileRevision(): string {
  return `${core.HQC_REVISION}+${core.PROTOCOL_REVISION}`;
}

/** The revisions a profile was built on, or null when none is recorded. */
function recordedRevision(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * The bot's client on the core (or a sim's, under its own `profileId`): the
 * engine under `dir/core`, sealed to a device key derived from the seed (in
 * production a credential, not in `dir`), so a copy of `dir` opens nothing. A first start builds the profile
 * from the seed. So does a start on a profile from another HQC or protocol
 * revision (`dir/hqc-revision`): every key in it is unusable, and under
 * another protocol revision the seed names another id. A `device-key` file from
 * a build that stored the key is deleted, with the store it sealed, and the
 * profile is built again.
 */
export function openBot(
  dir: string,
  seed: Buffer,
  opts: Omit<CoreClientOptions, "dir" | "deviceKey" | "profileId"> & { profileId?: string },
): CoreClient {
  const { profileId = "bot", ...rest } = opts;
  const coreDir = path.join(dir, "core");
  const deviceKey = core.deviceKeyFromSeed(seed);
  const stored = path.join(dir, "device-key");
  if (fs.existsSync(stored)) {
    fs.rmSync(coreDir, { recursive: true, force: true });
    fs.rmSync(stored, { force: true });
  }
  const revision = path.join(dir, "hqc-revision");
  const current = recordedRevision(revision) === profileRevision();
  if (current && fs.existsSync(path.join(coreDir, "state"))) {
    return new CoreClient({ ...rest, profileId, dir: coreDir, deviceKey });
  }
  // No profile yet, or one from another revision, whose keys, sessions and
  // friends' keys can never be used again: built afresh from the seed, which
  // derives the id the server's BOT_ID (or SIM_SEEDS) names.
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(coreDir, { recursive: true, force: true });
  const client = new CoreClient({ ...rest, profileId, dir: coreDir, deviceKey });
  client.engine.importLegacy(seed, SEEDED_EPOCH, null, Date.now());
  fs.writeFileSync(revision, `${profileRevision()}\n`);
  logger.startup(`[${profileId}] built from its seed on ${profileRevision()}`);
  return client;
}
