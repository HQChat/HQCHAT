// A seeded client's profile on the core (src/seeded-client.ts openBot, the
// bot's and the sims'): the first start builds it from the seed and records
// the HQC revision; later starts reopen it; a profile from another revision,
// or a key file from an older build, is built again from the seed, under the
// same id.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { core } from "../../src/core";
import { idOfSeed, openBot, profileRevision } from "../../src/seeded-client";

const OPTS = { serverUrl: "https://hqchat.test", hqn: false };

/** The id the engine signs in as: the digest of the record /auth/init carries. */
function signInId(client: ReturnType<typeof openBot>): string | null {
  const now = 1_790_000_000_000;
  let effects = client.engine.start(now, "test");
  // A restarted profile is locked until the device key opens it, as CoreClient does on needUnlock.
  if (effects.some((e) => e.kind === "needUnlock")) effects = client.engine.unlock(now);
  const init = effects.find((e) => e.path === "/auth/init");
  assert.ok(init?.body, "the engine signs in");
  const { pk, prekeyRoot, epoch } = JSON.parse(init.body.toString());
  return core.peerIdOfRecord(pk, prekeyRoot, epoch);
}

test("the first start builds the profile from the seed, and later starts reopen it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-"));
  try {
    const seed = crypto.randomBytes(32);
    const first = openBot(dir, seed, OPTS);
    assert.equal(signInId(first), idOfSeed(seed), "the seed's id");
    assert.equal(fs.readFileSync(path.join(dir, "hqc-revision"), "utf8").trim(), profileRevision());
    assert.ok(!fs.existsSync(path.join(dir, "device-key")), "no key is stored beside the data it seals");

    const again = openBot(dir, seed, OPTS);
    assert.equal(signInId(again), idOfSeed(seed), "a restart opens the same profile");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a profile from another revision is built again from the seed, without its old state", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-"));
  try {
    const seed = crypto.randomBytes(32);
    openBot(dir, seed, OPTS);
    // As a pre-v5.1 build left it: no revision file, and the TS client's state
    // with a friend whose key is pre-v5.1 too.
    fs.rmSync(path.join(dir, "hqc-revision"));
    const friend = core.hqcKeypairFromSeed(crypto.randomBytes(32));
    const friendId = core.peerId(friend.pk.toString("hex"));
    // The TS client's state file, as a pre-v5.1 build left it.
    fs.writeFileSync(
      path.join(dir, "state.json"),
      JSON.stringify({
        peers: { [friendId]: { id: friendId, username: "alice", pk: friend.pk.toString("hex") } },
        prekeys: null,
      }),
    );
    const rebuilt = openBot(dir, seed, OPTS);
    assert.equal(signInId(rebuilt), idOfSeed(seed), "the same id: BOT_ID still names it");
    assert.deepEqual(rebuilt.engine.friends(), [], "nothing from the old revision is carried");
    assert.equal(fs.readFileSync(path.join(dir, "hqc-revision"), "utf8").trim(), profileRevision());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the store opens only with the seed, and a key file from an older build is dropped", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqchat-bot-"));
  try {
    const seed = crypto.randomBytes(32);
    openBot(dir, seed, OPTS);
    // A build that stored its key left this behind: it goes, and the profile
    // is built again from the seed.
    fs.writeFileSync(path.join(dir, "device-key"), "00".repeat(32));
    const rebuilt = openBot(dir, seed, OPTS);
    assert.equal(signInId(rebuilt), idOfSeed(seed));
    assert.ok(!fs.existsSync(path.join(dir, "device-key")));
    assert.ok(!core.deviceKeyFromSeed(seed).equals(core.deviceKeyFromSeed(crypto.randomBytes(32))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
