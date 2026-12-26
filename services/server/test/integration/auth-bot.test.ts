// Sign-in with a helper bot configured (src/server/auth.ts, befriendBot): a
// new account gets the bot as a friend, and both are told to read their
// lists. Clients read the directory when told to, not on a clock: without
// that nudge the bot would not greet until it next reconnects.
//
// BOT_ID is read when auth.ts loads, so this file sets it first and loads
// the handler afterwards; that is also why it is a file of its own.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { core } from "@hqchat/common/core";
import { setLogLevel } from "@hqchat/common/logger";
import { DB } from "../../src/server/db/api";
import { q } from "../../src/server/db/pg";
import { EMQX } from "../../src/server/emqx";
import { testIdentity } from "../helpers/fixtures";
import { call as request } from "../helpers/http";
import { closePg, requirePg } from "../pg-helper";
import { signInProof } from "../reference/protocol/auth-proof";
import { HqcWrapper } from "../reference/protocol/hqc";

test.before(requirePg);

setLogLevel("silent");
const ORIGIN = "https://hqchat.test";
process.env.TRUSTED_PROXY = "x-real-ip";
process.env.AUTH_ORIGINS = ORIGIN;
const BOT = testIdentity(crypto.randomBytes(64).toString("hex"));
process.env.BOT_ID = BOT.id;
const { createAuthHandler } = require("../../src/server/auth") as typeof import("../../src/server/auth");
const handler = createAuthHandler();

const nudges: string[][] = [];
const realNudge = EMQX.notifyGraphChanged;
let brokerDown = false;
EMQX.notifyGraphChanged = async (ids: string[]) => {
  if (brokerDown) throw new Error("the broker is away");
  nudges.push(ids);
};

const SIGNING_KEY = (() => {
  const spki = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return spki.subarray(spki.length - 32).toString("base64");
})();
const created: string[] = [BOT.id];

/** A full init → verify by a new HQC identity; returns its id and the answer's status. */
async function signIn(): Promise<{ id: string; status: number }> {
  const { pk, sk } = HqcWrapper.keypairFromSeed(crypto.randomBytes(32));
  const pkHex = pk.toString("hex");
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
  const solution = signInProof(HqcWrapper.decapsulate(sk, ct), ORIGIN, pk, ct).toString("base64");
  const verify = await call("/auth/verify", { mqttSigningKey: SIGNING_KEY, ...rec, solution });
  return { id, status: verify.status };
}

const friendsOfBot = async (): Promise<string[]> =>
  (
    await q<{ id: string }>(
      `SELECT CASE WHEN id_lo = $1 THEN id_hi ELSE id_lo END AS id FROM friendships WHERE id_lo = $1 OR id_hi = $1`,
      [BOT.id],
    )
  ).rows.map((r) => r.id);

test.beforeEach(async () => {
  nudges.length = 0;
  brokerDown = false;
  await DB.ensureUser(BOT.id, BOT.record);
});
test.after(async () => {
  EMQX.notifyGraphChanged = realNudge;
  for (const sql of [
    `DELETE FROM mqtt_session_keys WHERE id = ANY($1::text[])`,
    `DELETE FROM sessions WHERE id = ANY($1::text[])`,
    `DELETE FROM friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`,
    `DELETE FROM auth_challenges WHERE id = ANY($1::text[])`,
    `DELETE FROM users WHERE id = ANY($1::text[])`,
  ]) {
    await q(sql, [created]);
  }
  await q(`DELETE FROM rate_counters WHERE key LIKE 'init:%' OR key LIKE 'verify:%'`);
  await closePg();
});

test("a new account gets the bot as a friend, and both are told to read their lists", async () => {
  const { id, status } = await signIn();
  assert.equal(status, 200);
  assert.ok((await friendsOfBot()).includes(id));
  assert.deepEqual(nudges, [[BOT.id, id]]);
});

test("a broker that is away does not fail the sign-in: the friendship stands", async () => {
  brokerDown = true;
  const { id, status } = await signIn();
  assert.equal(status, 200);
  assert.ok((await friendsOfBot()).includes(id));
  assert.deepEqual(nudges, []);
});
