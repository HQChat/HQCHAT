// The lanes of a friendship (cv/{id}/0|1, hs/{id}/0|1): each member writes on
// their own and reads the other's, once BOTH clients follow them. The server
// holds each account's word and says so in every /friends row (`split`).
//
// What is at stake is silence: a row that says "split" to a member whose
// friend reads only the shared topic sends every message where nobody
// listens. So the word is taken from a client that says it, taken back from
// one that does not know the lanes, and both members are told to read their
// lists whenever a row changes, since clients read them when told to.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { core } from "@hqchat/common/core";
import { setLogLevel } from "@hqchat/common/logger";
import { createApiHandler } from "../../src/server/api";
import { createAuthHandler } from "../../src/server/auth";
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
const auth = createAuthHandler();
const api = createApiHandler();

const nudges: string[][] = [];
const realNudge = EMQX.notifyGraphChanged;
let brokerDown = false;
EMQX.notifyGraphChanged = async (ids: string[]) => {
  if (brokerDown) throw new Error("the broker is away");
  nudges.push([...ids].sort());
};

const SIGNING_KEY = (() => {
  const spki = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }) as Buffer;
  return spki.subarray(spki.length - 32).toString("base64");
})();
const created: string[] = [];

interface Account {
  id: string;
  /** Signs in (again); `lanes` is what the sign-in says of the lanes, nothing when left out. */
  signIn: (lanes?: unknown) => Promise<{ status: number; lanes: unknown; token: string }>;
}

function newAccount(): Account {
  const { pk, sk } = HqcWrapper.keypairFromSeed(crypto.randomBytes(32));
  const pkHex = pk.toString("hex");
  const { id, record } = testIdentity(pkHex);
  created.push(id);
  const rec = { pk: pkHex, prekeyRoot: record.prekeyRoot, epoch: record.epoch };
  const call = (path: string, body: unknown) => request(auth, "POST", path, { body });
  return {
    id,
    signIn: async (lanes) => {
      const init = await call("/auth/init", {
        ...rec,
        origin: ORIGIN,
        kem: core.HQC_REVISION,
        proto: core.PROTOCOL_REVISION,
      });
      assert.equal(init.status, 200, init.text);
      const ct = Buffer.from(init.body.ct, "base64");
      const solution = signInProof(HqcWrapper.decapsulate(sk, ct), ORIGIN, pk, ct).toString("base64");
      const verify = await call("/auth/verify", {
        mqttSigningKey: SIGNING_KEY,
        ...rec,
        solution,
        ...(lanes === undefined ? {} : { lanes }),
      });
      return { status: verify.status, lanes: verify.body.lanes, token: verify.body.sessionToken };
    },
  };
}

/** Says whether the client follows the lanes; returns the status and what the server holds. */
async function tell(token: string, body: unknown): Promise<{ status: number; lanes: unknown }> {
  const res = await request(api, "POST", "/lanes", { body, token });
  return { status: res.status, lanes: res.body.lanes };
}

/** What `token`'s list says of its friendship with `friend`. */
async function split(token: string, friend: string): Promise<unknown> {
  const res = await request(api, "GET", "/friends", { token });
  assert.equal(res.status, 200, res.text);
  const row = (res.body.friends as Array<{ id: string; split: unknown }>).find((f) => f.id === friend);
  assert.ok(row, "the friend is listed");
  return row.split;
}

/** Two friends, signed in by clients that know the lanes and have said nothing yet. */
async function friends(): Promise<[Account & { token: string }, Account & { token: string }]> {
  const [a, b] = [newAccount(), newAccount()];
  const [ta, tb] = [(await a.signIn(true)).token, (await b.signIn(true)).token];
  await DB.createFriendship(a.id, b.id);
  nudges.length = 0;
  return [
    { ...a, token: ta },
    { ...b, token: tb },
  ];
}

/** Sign-ins are counted per address and per key; a test signs in more often than a person does. */
const forgetRates = () => q(`DELETE FROM rate_counters WHERE key LIKE 'init:%' OR key LIKE 'verify:%'`);

test.beforeEach(async () => {
  nudges.length = 0;
  brokerDown = false;
  await forgetRates();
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
  await forgetRates();
  await closePg();
});

test("a sign-in answers what the server holds, and knowing the lanes is not following them", async () => {
  const a = newAccount();
  const first = await a.signIn(true);
  assert.equal(first.status, 200);
  assert.equal(first.lanes, false, "nothing is taken from the sign-in itself");

  assert.deepEqual(await tell(first.token, { follows: true }), { status: 200, lanes: true });
  assert.equal((await a.signIn(true)).lanes, true, "held across sign-ins");
  assert.deepEqual(nudges, [], "with no friend, nobody has a row to read again");
});

test("a row says split once both follow the lanes, and both are told each time it may change", async () => {
  const [a, b] = await friends();
  const both = [[a.id, b.id].sort()];
  assert.equal(await split(a.token, b.id), false);

  await tell(a.token, { follows: true });
  assert.deepEqual(nudges, both);
  assert.equal(await split(a.token, b.id), false, "one of the two is not enough");
  assert.equal(await split(b.token, a.id), false);

  nudges.length = 0;
  await tell(b.token, { follows: true });
  assert.deepEqual(nudges, both);
  assert.equal(await split(a.token, b.id), true);
  assert.equal(await split(b.token, a.id), true);

  // Said again, nothing changes and nobody is told.
  nudges.length = 0;
  assert.deepEqual(await tell(b.token, { follows: true }), { status: 200, lanes: true });
  assert.deepEqual(nudges, []);

  // The broker refused it a lane: the client takes its word back.
  assert.deepEqual(await tell(b.token, { follows: false }), { status: 200, lanes: false });
  assert.deepEqual(nudges, both);
  assert.equal(await split(a.token, b.id), false);
  assert.equal(await split(b.token, a.id), false);
});

test("past a few changes in an hour the change still holds, and only the account itself is told", async () => {
  const [a, b] = await friends();
  const both = [[a.id, b.id].sort()];
  for (let i = 0; i < 6; i++) {
    nudges.length = 0;
    await tell(a.token, { follows: i % 2 === 0 });
    assert.deepEqual(nudges, both, `change ${i + 1} is told to the friend`);
  }
  nudges.length = 0;
  assert.deepEqual(await tell(a.token, { follows: true }), { status: 200, lanes: true });
  assert.deepEqual(nudges, [[a.id]], "the seventh change in the hour");
  await tell(b.token, { follows: true });
  assert.equal(await split(b.token, a.id), true, "the word itself was recorded");
});

test("only a plain yes is taken as following the lanes", async () => {
  const [a, b] = await friends();
  await tell(b.token, { follows: true });
  for (const body of [{}, { follows: "true" }, { follows: 1 }, { follows: null }, undefined]) {
    await tell(a.token, { follows: true });
    assert.deepEqual(await tell(a.token, body), { status: 200, lanes: false }, JSON.stringify(body));
    assert.equal(await split(b.token, a.id), false);
  }
});

test("a sign-in that does not name the lanes voids what an earlier client said", async () => {
  const [a, b] = await friends();
  await tell(a.token, { follows: true });
  await tell(b.token, { follows: true });
  assert.equal(await split(b.token, a.id), true);

  // An older app installed over the newer one: it reads the shared topic alone.
  for (const said of [undefined, false, "true"]) {
    await forgetRates();
    await tell((await a.signIn(true)).token, { follows: true });
    nudges.length = 0;
    const old = await a.signIn(said);
    assert.equal(old.status, 200);
    assert.equal(old.lanes, false);
    assert.deepEqual(nudges, [[a.id, b.id].sort()], "the friend is told to read the row again");
    assert.equal(await split(b.token, a.id), false);
  }

  // Signed in by such a client once more, nothing changes and nobody is told.
  nudges.length = 0;
  await a.signIn();
  assert.deepEqual(nudges, []);
});

test("a broker that is away fails neither the word nor the sign-in: the row is right at the next read", async () => {
  const [a, b] = await friends();
  await tell(b.token, { follows: true });
  brokerDown = true;
  assert.deepEqual(await tell(a.token, { follows: true }), { status: 200, lanes: true });
  assert.equal(await split(b.token, a.id), true);

  const old = await a.signIn();
  assert.equal(old.status, 200);
  assert.equal(await split(b.token, a.id), false);
});

test("the word needs a session", async () => {
  assert.equal((await request(api, "POST", "/lanes", { body: { follows: true } })).status, 401);
});
