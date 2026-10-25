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

/** The id a seed derives: what the server's BOT_ID names. */
export function idOfSeed(seed: Buffer): string {
  return core.peerId(core.hqcKeypairFromSeed(seed).pk.toString("hex"));
}

/**
 * The bot's client on the core (or a sim's, under its own `profileId`): the
 * engine under `dir/core`, sealed to a device key derived from the seed (in
 * production a credential, not in `dir`), so a copy of `dir` opens nothing. A first start builds the profile
 * from the seed, importing the friends, sessions and prekeys the TS client
 * left in `state.json`. A `device-key` file from a build that stored the key
 * is deleted, with the store it sealed, and the profile is built again.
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
  if (fs.existsSync(path.join(coreDir, "state"))) {
    return new CoreClient({ ...rest, profileId, dir: coreDir, deviceKey });
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(coreDir, { recursive: true, force: true });
  const client = new CoreClient({ ...rest, profileId, dir: coreDir, deviceKey });
  const legacy = [path.join(dir, "state.json"), path.join(dir, "state.json.imported")].find((f) => fs.existsSync(f));
  const imported = client.engine.importLegacy(seed, legacy ? fs.readFileSync(legacy, "utf8") : null, Date.now());
  for (const id of imported.unreadable) {
    logger.warn(
      `[${profileId}] the session with ${id.slice(0, 12)}… could not be read; the next message opens a new one`,
    );
  }
  if (legacy?.endsWith("state.json")) fs.renameSync(legacy, `${legacy}.imported`);
  logger.startup(`[${profileId}] moved to the core${legacy ? ` with the state in ${path.basename(legacy)}` : ""}`);
  return client;
}
