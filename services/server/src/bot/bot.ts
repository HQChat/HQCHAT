/**
 * The helper bot: an ordinary HQChat account on the Rust core (the same Engine
 * the apps link, through src/common/core-client.ts), so it uses nothing a
 * third-party client could not. It accepts every invite, greets each new
 * friend once and answers messages (replies.ts).
 *
 *   BASE_URL        the server's origin                (http://127.0.0.1:8090)
 *   MQTT_URL        the broker's WebSocket endpoint     (ws://127.0.0.1:8083/mqtt)
 *   BOT_USERNAME    handle to claim                     (helper)
 *   BOT_SEED        32-byte hex identity seed; generated into BOT_STATE_DIR when unset
 *   BOT_STATE_DIR   where the seed and state persist    (./.bot)
 *   SUPPORT_EMAIL   address given by /support
 *
 * The identity still derives from the seed, so the bot keeps its id across
 * the move to the core. The server befriends every new account to the
 * identity named by BOT_ID; `bot --print-id` prints that id for the
 * configured seed and exits.
 *
 * State in BOT_STATE_DIR: `seed` (when BOT_SEED is unset; in production the
 * seed is a credential and is not here), `core/` (the engine's sealed blobs,
 * under a device key derived from the seed), `greeted.json`, and
 * `state.json.imported`, the TS client's state
 * the core imported on its first start, kept as a backup.
 */

import "../common/config";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { core } from "../common/core";
import { CoreClient, type CoreClientOptions } from "../common/core-client";
import { startHealthMonitor } from "../common/health-monitor";
import { logger } from "../common/logger";
import { initObservability } from "../common/observability";
import { reply } from "./replies";

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:8090").replace(/\/$/, "");
const MQTT_URL = process.env.MQTT_URL || "ws://127.0.0.1:8083/mqtt";
const USERNAME = process.env.BOT_USERNAME || "helper";
const STATE_DIR = process.env.BOT_STATE_DIR || path.join(process.cwd(), ".bot");
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL || "support@example.com";
/** How often a welcome that failed is sent again. */
const GREET_RETRY_MS = 15_000;

const WELCOME = (name: string) =>
  [
    `welcome to hqchat, @${name}.`,
    "",
    "i'm helper — the account you start with, so your first conversation isn't an empty screen. this chat is end-to-end encrypted like every other one: the server relays it and can't read it.",
    "",
    "try /help for what i can do, or just say hello.",
  ].join("\n");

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
 * from the seed. So does a start on a profile from another HQC revision
 * (`dir/hqc-revision`): every key in it is unusable. A `device-key` file from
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
  const current = recordedRevision(revision) === core.HQC_REVISION;
  if (current && fs.existsSync(path.join(coreDir, "state"))) {
    return new CoreClient({ ...rest, profileId, dir: coreDir, deviceKey });
  }
  // No profile yet, or one from another HQC revision, whose keys, sessions and
  // friends' keys can never be used again: built afresh from the seed, which
  // derives the same id the server's BOT_ID (or SIM_SEEDS) names.
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(coreDir, { recursive: true, force: true });
  const client = new CoreClient({ ...rest, profileId, dir: coreDir, deviceKey });
  client.engine.importLegacy(seed, null, Date.now());
  fs.writeFileSync(revision, `${core.HQC_REVISION}\n`);
  logger.startup(`[${profileId}] built from its seed on ${core.HQC_REVISION}`);
  return client;
}

/** The HQC revision a profile was built on, or null when none is recorded. */
function recordedRevision(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** The ids already welcomed, persisted so a restart never greets twice. */
export class Greeted {
  private readonly ids: Set<string>;

  constructor(private readonly file: string) {
    this.ids = new Set(fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as string[]) : []);
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    this.ids.add(id);
    fs.writeFileSync(this.file, JSON.stringify([...this.ids]), { mode: 0o600 });
  }
}

/** The bot's behaviour on top of a started client. */
export class Bot {
  /** Welcomes in flight, by message id: a friend counts as greeted once the broker has it. */
  private readonly greeting = new Map<string, string>();
  /** Welcomes the core marked failed, by message id, waiting to be sent again. */
  private readonly failed = new Set<string>();
  private claimed = false;

  constructor(
    private readonly client: CoreClient,
    private readonly greeted: Greeted,
    private readonly username = USERNAME,
    retryMs = GREET_RETRY_MS,
  ) {
    setInterval(() => this.retryGreetings(), retryMs).unref();
    client.onMessage((m) => this.answer(m.peer, m.text));
    client.onEffect((e) => {
      if (e.kind === "invitesChanged") this.acceptInvites();
      else if (e.kind === "friendsChanged") this.greetFriends();
      else if (e.kind === "messageStatus") this.settleGreeting(e.msgId!, e.state!);
      else if (e.kind === "connection" && e.state === "connected") this.claimUsername();
    });
  }

  private answer(peer: string, text: string): void {
    try {
      this.client.send(peer, reply(text, { supportEmail: SUPPORT_EMAIL }));
    } catch (e) {
      logger.warn(`[bot] could not reply to ${peer.slice(0, 12)}…: ${(e as Error).message}`);
    }
  }

  private claimUsername(): void {
    if (this.claimed) return;
    this.claimed = true;
    this.client.run(() => this.client.engine.setUsername(this.username));
  }

  acceptInvites(): void {
    for (const invite of this.client.engine.invites()) {
      this.client.run(() => this.client.engine.accept(invite.id));
    }
  }

  greetFriends(): void {
    const pending = new Set(this.greeting.values());
    for (const friend of this.client.engine.friends()) {
      if (this.greeted.has(friend.id) || pending.has(friend.id)) continue;
      try {
        this.greeting.set(this.client.send(friend.id, WELCOME(friend.username || "there")), friend.id);
      } catch (e) {
        logger.warn(`[bot] could not greet ${friend.id.slice(0, 12)}…: ${(e as Error).message}`);
      }
    }
  }

  /**
   * The server befriends a new account before its app publishes prekeys, so
   * the first welcome usually fails: the same message goes again until the
   * broker takes it.
   */
  retryGreetings(): void {
    for (const msgId of this.failed) {
      this.failed.delete(msgId);
      this.client.run(() => this.client.engine.retry(msgId, Date.now()));
    }
  }

  /** A welcome the broker took counts; a failed one waits for retryGreetings. */
  private settleGreeting(msgId: string, state: string): void {
    const id = this.greeting.get(msgId);
    if (!id) return;
    if (state === "failed") this.failed.add(msgId);
    else if (state === "sent" || state === "queued" || state === "delivered") {
      this.greeting.delete(msgId);
      this.failed.delete(msgId);
      this.greeted.add(id);
    }
  }
}

function main(): void {
  initObservability("bot");
  startHealthMonitor();
  const seed = loadSeed(STATE_DIR);
  logger.startup(`[bot] id ${idOfSeed(seed)} (set BOT_ID to this on the server)`);
  const client = openBot(STATE_DIR, seed, {
    serverUrl: BASE_URL,
    wssUrl: MQTT_URL,
    // The broker's WebSocket is the bot's private path; hqn/1 is for the internet.
    hqn: false,
    log: (line) => logger.debug(`[bot] ${line}`),
  });
  new Bot(client, new Greeted(path.join(STATE_DIR, "greeted.json")));
  client.onEffect((e) => {
    if (e.kind === "connection") logger.debug(`[bot] ${e.state}`);
    if (e.kind === "connection" && e.state === "connected")
      logger.startup(`[bot] connected to the broker at ${MQTT_URL}`);
  });
  client.start();
}

if (require.main === module) {
  if (process.argv.includes("--print-id")) console.log(idOfSeed(loadSeed(STATE_DIR)));
  else main();
}
