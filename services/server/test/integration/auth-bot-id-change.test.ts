// The helper bot's id changes with the protocol revision (src/server/auth.ts,
// users.ensureUser): the deployment names the new id before the bot has
// signed in under it, and the bot's account moves at that sign-in. Whatever
// the database holds about the two ids by then, the sign-in must succeed:
// a bot that cannot sign in greets and answers nobody.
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
const { createAuthHandler } = require("../../src/server/auth") as typeof import("../../src/server/auth");
const handler = createAuthHandler();

const realNudge = EMQX.notifyGraphChanged;
const realRevoke = EMQX.revokeMailboxes;
const nudges: string[][] = [];
EMQX.notifyGraphChanged = async (ids: string[]) => {
  nudges.push(ids);
};
EMQX.revokeMailboxes = async () => {};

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

test.after(async () => {
  EMQX.notifyGraphChanged = realNudge;
  EMQX.revokeMailboxes = realRevoke;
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

test(
  "a bot under a new key takes its reserved handle from the account that had it",
  { todo: "waits on what becomes of the earlier bot's account and its friendships" },
  async () => {
    const earlier = await createUser(randomKey(), "founder");
    const next = await createUser(randomKey());
    created.push(earlier, next);
    assert.equal(await DB.setUsername(next, "founder", next), true);
    assert.equal(await DB.getIdByUsername("founder"), next);
  },
);
