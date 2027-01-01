// The helper bot's id changes (src/server/auth.ts, users.ensureUser,
// users.recordBot), and the deployment names the new id before the bot has
// signed in under it.
//
// With the protocol revision the key stays: the bot's account moves at that
// sign-in, and whatever the database holds about the two ids by then, the
// sign-in must succeed: a bot that cannot sign in greets and answers nobody.
//
// With a new key there is no account to move. The server keeps which account
// the bot signed in as (020_bot_account.sql); when BOT_ID names another one,
// the earlier account is deleted as an account deletion does, so its handle
// is free for the bot and nobody keeps a bot that never answers.
//
// BOT_ID is read when auth.ts loads, so this file sets it first and loads
// the handler afterwards; that is also why it is a file of its own.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { core } from "@hqchat/common/core";
import { setLogLevel } from "@hqchat/common/logger";
import { DB } from "../../src/server/db/api";
import { one, q } from "../../src/server/db/pg";
import { EMQX } from "../../src/server/emqx";
import { createUser, testIdentity } from "../helpers/fixtures";
import { call as request } from "../helpers/http";
import { closePg, requirePg } from "../pg-helper";
import { signInProof } from "../reference/protocol/auth-proof";
import { HqcWrapper } from "../reference/protocol/hqc";

test.before(requirePg);

setLogLevel("silent");
const ORIGIN = "https://hqchat.test";
process.env.TRUSTED_PROXY = "x-real-ip";
process.env.AUTH_ORIGINS = ORIGIN;

type Key = { pk: Buffer; sk: Buffer };
const newKey = (): Key => HqcWrapper.keypairFromSeed(crypto.randomBytes(32));
const randomKey = () => crypto.randomBytes(64).toString("hex");
const tag = () => crypto.randomBytes(4).toString("hex");
/** The v2 rule: sha256 of the lowercase hex key. */
const v2Id = (pk: string) => crypto.createHash("sha256").update(pk, "utf8").digest("hex");

const BOT_KEY = newKey();
const BOT_PK = BOT_KEY.pk.toString("hex");
/** The id the bot goes by from its next sign-in on, which the server is already told. */
const BOT = testIdentity(BOT_PK);
/** The id its account still has. */
const OLD_BOT = v2Id(BOT_PK);
process.env.BOT_ID = BOT.id;
const { createAuthHandler, settleBotAccount } =
  require("../../src/server/auth") as typeof import("../../src/server/auth");
const handler = createAuthHandler();

const real = {
  notifyGraphChanged: EMQX.notifyGraphChanged,
  revokeMailboxes: EMQX.revokeMailboxes,
  revokeFriendshipTopics: EMQX.revokeFriendshipTopics,
  kick: EMQX.kick,
};
const nudges: string[][] = [];
const kicked: string[] = [];
const revoked: string[][] = [];
let brokerDown = false;
EMQX.notifyGraphChanged = async (ids: string[]) => {
  if (brokerDown) throw new Error("the broker is away");
  nudges.push(ids);
};
EMQX.revokeMailboxes = async () => {};
EMQX.revokeFriendshipTopics = async (a: string, b: string) => {
  revoked.push([a, b]);
};
EMQX.kick = async (id: string) => {
  kicked.push(id);
  return true;
};

const SIGNING_KEY = (() => {
  const spki = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return spki.subarray(spki.length - 32).toString("base64");
})();
const created: string[] = [BOT.id, OLD_BOT];

/** A full init → verify by `key`; returns its id and the answer's status. */
async function signIn(key: Key): Promise<{ id: string; status: number }> {
  const pkHex = key.pk.toString("hex");
  const { id, record } = testIdentity(pkHex);
  created.push(id);
  const rec = { pk: pkHex, prekeyRoot: record.prekeyRoot, epoch: record.epoch };
  const call = (path: string, body: unknown) => request(handler, "POST", path, { body });
  const init = await call("/auth/init", {
    ...rec,
    origin: ORIGIN,
    kem: core.HQC_REVISION,
    proto: core.PROTOCOL_REVISION,
  });
  assert.equal(init.status, 200, init.text);
  const ct = Buffer.from(init.body.ct, "base64");
  const solution = signInProof(HqcWrapper.decapsulate(key.sk, ct), ORIGIN, key.pk, ct).toString("base64");
  const verify = await call("/auth/verify", { mqttSigningKey: SIGNING_KEY, ...rec, solution });
  return { id, status: verify.status };
}

const friendsOf = async (id: string): Promise<string[]> => (await DB.getFriendsList(id)).map((f) => f.id).sort();
const recorded = async (): Promise<string[]> =>
  (await q<{ id: string }>(`SELECT id FROM bot_account`)).rows.map((r) => r.id);
const exists = async (id: string): Promise<boolean> => (await one(`SELECT 1 FROM users WHERE id = $1`, [id])) !== null;
/** Says the bot last signed in as `id`, or with no id that it never did. */
async function record(id?: string): Promise<void> {
  await q(`DELETE FROM bot_account`);
  if (id) await q(`INSERT INTO bot_account (id) VALUES ($1)`, [id]);
}
/** An account the bot had before, under another key, with `handle`. */
async function earlierBot(handle: string): Promise<string> {
  await q(`UPDATE users SET username = NULL WHERE username = $1`, [handle]);
  const id = await createUser(randomKey(), handle);
  created.push(id);
  return id;
}

test.beforeEach(async () => {
  nudges.length = 0;
  kicked.length = 0;
  revoked.length = 0;
  brokerDown = false;
  await record();
  // One address signs in throughout: its attempts are not what is tested.
  await q(`DELETE FROM rate_counters WHERE key LIKE 'init:%' OR key LIKE 'verify:%'`);
});

test.after(async () => {
  Object.assign(EMQX, real);
  await q(`DELETE FROM bot_account`);
  for (const sql of [
    `DELETE FROM mqtt_session_keys WHERE id = ANY($1::text[])`,
    `DELETE FROM sessions WHERE id = ANY($1::text[])`,
    `DELETE FROM friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`,
    `DELETE FROM ended_friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`,
    `DELETE FROM auth_challenges WHERE id = ANY($1::text[])`,
    `DELETE FROM users WHERE id = ANY($1::text[])`,
  ]) {
    await q(sql, [created]);
  }
  await q(`DELETE FROM rate_counters WHERE key LIKE 'init:%' OR key LIKE 'verify:%'`);
  await closePg();
});

test("a bot befriended to its own next id, and whose friends already have it, signs in and moves", async () => {
  const name = `bot_${tag()}`;
  await q(`INSERT INTO users (id, identity_pk, username) VALUES ($1, $2, $3)`, [OLD_BOT, BOT_PK, name]);
  const longTimeFriend = await createUser(randomKey());
  const friendOfBoth = await createUser(randomKey());
  created.push(longTimeFriend, friendOfBoth);
  await DB.createFriendship(OLD_BOT, longTimeFriend);
  await DB.createFriendship(OLD_BOT, friendOfBoth);
  await record(OLD_BOT);

  // The server is told the next id while the account still has the old one.
  // An account made meanwhile gets no bot yet: there is none under that id.
  const early = await signIn(newKey());
  assert.equal(early.status, 200);
  assert.deepEqual(await friendsOf(early.id), []);

  // An earlier server befriended every sign-in to the id it was told,
  // account or not: the bot under its old id, and a friend it already had.
  await DB.createFriendship(OLD_BOT, BOT.id);
  await DB.createFriendship(friendOfBoth, BOT.id);
  const kept = await one<{ convo_id: string }>(
    `SELECT convo_id FROM friendships WHERE LEAST(id_lo, id_hi) = LEAST($1, $2) AND GREATEST(id_lo, id_hi) = GREATEST($1, $2)`,
    [friendOfBoth, BOT.id],
  );

  nudges.length = 0;
  const bot = await signIn(BOT_KEY);
  assert.equal(bot.status, 200, "the bot signs in under its next id");
  assert.equal(bot.id, BOT.id);

  assert.equal(await one(`SELECT 1 FROM users WHERE id = $1`, [OLD_BOT]), null, "the old id is gone");
  assert.equal(await DB.getUsername(BOT.id), name, "the handle followed");
  assert.equal(await DB.currentId(OLD_BOT), BOT.id);
  assert.deepEqual(await recorded(), [BOT.id], "the bot's account is known under its next id");
  assert.deepEqual(kicked, [], "a moved account is not a retired one");
  assert.deepEqual(await friendsOf(BOT.id), [longTimeFriend, friendOfBoth].sort(), "each friend once, and not itself");
  assert.equal(
    (await DB.getFriendsList(friendOfBoth)).find((f) => f.id === BOT.id)?.convo_id,
    kept?.convo_id,
    "a friendship the next id already had keeps its topics",
  );
  assert.deepEqual(await friendsOf(longTimeFriend), [BOT.id]);
  assert.equal(
    (await one<{ n: number }>(`SELECT count(*)::int AS n FROM friendships WHERE id_lo = $1 OR id_hi = $1`, [OLD_BOT]))
      ?.n,
    0,
    "no friendship names the old id",
  );
  assert.deepEqual(
    nudges.map((ids) => [...ids].sort()),
    [[BOT.id, longTimeFriend, friendOfBoth].sort()],
    "the bot and its friends are told to read their lists",
  );

  // From here on it is the bot every sign-in is befriended to.
  const again = await signIn(BOT_KEY);
  assert.equal(again.status, 200, "and it signs in again");
  const late = await signIn(newKey());
  assert.equal(late.status, 200);
  assert.deepEqual(await friendsOf(late.id), [BOT.id]);
});

test("the bot's first sign-in says which account it is, and retires nothing", async () => {
  const bot = await signIn(BOT_KEY);
  assert.equal(bot.status, 200);
  assert.deepEqual(await recorded(), [BOT.id]);
  assert.deepEqual(kicked, []);

  assert.equal((await signIn(BOT_KEY)).status, 200);
  assert.deepEqual(await recorded(), [BOT.id]);
  assert.deepEqual(kicked, []);

  const other = await signIn(newKey());
  assert.equal(other.status, 200);
  assert.deepEqual(await recorded(), [BOT.id], "no other sign-in touches it");
});

test("a bot under a new key: its earlier account is deleted, and the handle is free for it", async () => {
  const earlier = await earlierBot("founder");
  const friend = await createUser(randomKey());
  const inviter = await createUser(randomKey());
  const admin = await createUser(randomKey());
  created.push(friend, inviter, admin);
  await DB.createFriendship(earlier, friend);
  await q(`INSERT INTO invites (to_id, from_id) VALUES ($1, $2)`, [earlier, inviter]);
  await DB.createFriendship(admin, earlier);
  const group = await DB.createGroup(admin, 50);
  assert.ok(group !== "limit");
  try {
    assert.equal((await DB.inviteToGroup(admin, group.id, earlier, 1, 32)).outcome, "invited");
    assert.equal((await DB.acceptGroupInvite(earlier, group.id, 50)).outcome, "accepted");
    await record(earlier);

    const bot = await signIn(BOT_KEY);
    assert.equal(bot.status, 200);

    assert.equal(await exists(earlier), false, "the earlier account is gone");
    assert.deepEqual(await recorded(), [BOT.id]);
    assert.deepEqual(await friendsOf(friend), [], "nobody keeps a bot that never answers");
    assert.equal(
      (await one<{ n: number }>(`SELECT count(*)::int AS n FROM invites WHERE to_id = $1 OR from_id = $1`, [earlier]))
        ?.n,
      0,
    );
    assert.deepEqual(
      (await DB.listGroups(admin)).groups.find((g) => g.id === group.id)?.members.map((m) => m.id),
      [admin],
      "it left its groups as a deleted account does",
    );
    assert.deepEqual(kicked, [earlier], "its connection is closed");
    assert.deepEqual(
      revoked.map((pair) => [...pair].sort()).sort(),
      [[earlier, friend].sort(), [admin, earlier].sort()].sort(),
    );
    assert.deepEqual(
      [...new Set(nudges.flat())].sort(),
      [admin, friend].sort(),
      "those who listed it read their lists again",
    );

    assert.equal(await DB.setUsername(BOT.id, "founder", BOT.id), true, "the bot takes the handle");
    assert.equal(await DB.getIdByUsername("founder"), BOT.id);

    // The friend's next sign-in gives it the bot there is now.
    kicked.length = 0;
    assert.equal((await signIn(BOT_KEY)).status, 200);
    assert.deepEqual(kicked, [], "and the bot's next sign-in retires nothing");
    assert.equal(await exists(BOT.id), true);
  } finally {
    await q(`DELETE FROM groups WHERE id = $1`, [group.id]);
    await q(`UPDATE users SET username = NULL WHERE id = $1`, [BOT.id]);
  }
});

test("the broker being away does not stop the bot's sign-in: the earlier account is deleted all the same", async () => {
  const earlier = await earlierBot("founder");
  await record(earlier);
  brokerDown = true;
  assert.equal((await signIn(BOT_KEY)).status, 200);
  assert.equal(await exists(earlier), false);
  assert.deepEqual(await recorded(), [BOT.id]);
});

test("an earlier account with a handle of its own is somebody's: it is left", async () => {
  const somebody = await createUser(randomKey(), `user_${tag()}`);
  const friend = await createUser(randomKey());
  created.push(somebody, friend);
  await DB.createFriendship(somebody, friend);
  await record(somebody);

  assert.equal((await signIn(BOT_KEY)).status, 200);
  assert.equal(await exists(somebody), true);
  assert.deepEqual(await friendsOf(somebody), [friend]);
  assert.deepEqual(kicked, []);
  assert.deepEqual(await recorded(), [BOT.id], "the bot's account is the one it signed in as");
});

test("an earlier account with no handle is retired too", async () => {
  const earlier = await createUser(randomKey());
  created.push(earlier);
  await record(earlier);
  assert.equal((await signIn(BOT_KEY)).status, 200);
  assert.equal(await exists(earlier), false);
});

test("an earlier account that is already gone leaves nothing to do", async () => {
  await record("ab".repeat(32));
  assert.equal((await signIn(BOT_KEY)).status, 200);
  assert.deepEqual(await recorded(), [BOT.id]);
  assert.deepEqual(kicked, []);
});

test("at start the server does the same for the account BOT_ID names", async () => {
  assert.equal((await signIn(BOT_KEY)).status, 200);
  const earlier = await earlierBot("founder");
  const friend = await createUser(randomKey());
  created.push(friend);
  await DB.createFriendship(earlier, friend);
  await record(earlier);
  nudges.length = 0;

  await settleBotAccount();
  assert.equal(await exists(earlier), false);
  assert.deepEqual(await recorded(), [BOT.id]);
  assert.deepEqual(kicked, [earlier]);
  assert.deepEqual(nudges, [[friend]]);

  await settleBotAccount();
  assert.deepEqual(kicked, [earlier], "once");
});

test("at start, before the bot has an account under BOT_ID, nothing is recorded or retired", async () => {
  const earlier = await earlierBot("founder");
  await record(earlier);
  await q(`DELETE FROM friendships WHERE id_lo = $1 OR id_hi = $1`, [BOT.id]);
  await q(`DELETE FROM mqtt_session_keys WHERE id = $1`, [BOT.id]);
  await q(`DELETE FROM sessions WHERE id = $1`, [BOT.id]);
  await q(`DELETE FROM users WHERE id = $1`, [BOT.id]);

  await settleBotAccount();
  assert.equal(await exists(earlier), true, "the earlier bot stays until the next one signs in");
  assert.deepEqual(await recorded(), [earlier]);
});

test("at start, a database that is away is said and does not stop the server", async (t) => {
  t.mock.method(DB, "currentId", async () => {
    throw new Error("the database is away");
  });
  await settleBotAccount();
});
