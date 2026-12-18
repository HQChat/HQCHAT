// Full-size HQC-256 keys are stored only where key material belongs; every
// identifier is a 64-character client id, enforced by the schema.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { DB } from "../../src/server/db/api";
import { q } from "../../src/server/db/pg";
import { createUser, TEST_EPOCH, testIdentity } from "../helpers/fixtures";
import { closePg, requirePg } from "../pg-helper";
import { peerId } from "../reference/protocol/identity";

test.before(requirePg);

const PUBLIC_KEY_BYTES = 7237;

const bigPk = () => crypto.randomBytes(PUBLIC_KEY_BYTES).toString("hex");

const tag = () => crypto.randomBytes(4).toString("hex");

test("a full-size key survives every table that legitimately holds one", async () => {
  const pk = bigPk();
  const name = `bigkey_${tag()}`;

  const id = await createUser(pk, name);
  assert.deepEqual(await DB.identityRecord(id), testIdentity(pk).record, "the record is served back intact");
  assert.equal(await DB.getUsername(id), name);

  const medium = { index: 0, prekey: bigPk(), path: Array.from({ length: 9 }, () => tag().repeat(8)) };
  const oneTime = [
    { id: 0, prekey: bigPk() },
    { id: 1, prekey: bigPk() },
  ];
  await DB.putPrekeyBundle(id, [medium], oneTime, 0);
  const claimed = await DB.claimPrekey(id, 0);
  assert.equal(claimed?.medium.prekey, medium.prekey, "a full-size medium-term key round-trips");
  assert.equal(claimed?.oneTime?.prekey, oneTime[0]!.prekey, "and a one-time one");
  assert.equal(claimed?.oneTime?.id, 0, "with the client's own index for it");
  assert.equal(await DB.countOneTimePrekeys(id), 1, "the claimed key is consumed");

  await DB.deleteUser(id);
  assert.equal(await DB.identityRecord(id), null, "and the key goes with the account");
});

test("users refuses a v3 row whose record does not hash to its id", async () => {
  const pk = bigPk();
  const { id, record } = testIdentity(pk);
  const insert = (rowId: string, root: string, epoch: number | null) =>
    q(`INSERT INTO users (id, identity_pk, prekey_root, epoch) VALUES ($1, $2, $3, $4)`, [rowId, pk, root, epoch]);
  const otherRoot = crypto.randomBytes(32).toString("hex");
  await assert.rejects(() => insert(id, otherRoot, TEST_EPOCH), /violates check constraint/, "another root");
  await assert.rejects(
    () => insert(id, record.prekeyRoot, TEST_EPOCH + 604_800),
    /violates check constraint/,
    "another epoch",
  );
  await assert.rejects(() => insert(id, record.prekeyRoot, null), /violates check constraint/, "a root alone");
  await assert.rejects(
    () => insert(testIdentity(pk, otherRoot).id, otherRoot, TEST_EPOCH + 1),
    /violates check constraint/,
    "an epoch off a week boundary",
  );
  await insert(id, record.prekeyRoot, TEST_EPOCH);
  await DB.deleteUser(id);
});

test("users refuses a row whose key does not hash to its id", async () => {
  const id = peerId(bigPk());
  await assert.rejects(
    () => q(`INSERT INTO users (id, identity_pk) VALUES ($1, $2)`, [id, bigPk()]),
    /users_check|violates check constraint/,
    "a key that does not hash to the id must be refused",
  );
});

test("users refuses an id that is not 64 hex characters", async () => {
  const pk = bigPk();
  for (const bad of [pk, pk.slice(0, 63), peerId(pk).toUpperCase(), "g".repeat(64)]) {
    await assert.rejects(
      () => q(`INSERT INTO users (id, identity_pk) VALUES ($1, $2)`, [bad, pk]),
      /violates check constraint/,
      `${bad.slice(0, 16)}… (${bad.length} chars) must be refused as an id`,
    );
  }
});

test("the identity, graph and ACL tables are keyed by a 64-character id", async () => {
  const id = tag();
  const [na, nb] = [`big_a_${id}`, `big_b_${id}`];

  const a = await createUser(bigPk(), na);
  const b = await createUser(bigPk(), nb);

  await DB.setUsername(a, `big_a2_${id}`);
  assert.equal(await DB.getUsername(a), `big_a2_${id}`);

  await DB.invite(a, nb);
  assert.equal((await DB.getMyInvites(b)).length, 1);
  assert.equal(await DB.acceptInvite(a, b, 150), "accepted");
  assert.ok(await DB.areFriends(a, b), "friendship pair key");

  await DB.deleteUser(a);
  await DB.deleteUser(b);
});

test("the ephemeral tier is keyed by id too", async () => {
  const a = await createUser(bigPk());

  await DB.setPushToken(a, "ios", "production", "tok-1");
  await DB.setPushToken(a, "ios", "production", "tok-2");
  assert.equal((await DB.getPushToken(a))?.token, "tok-2");

  const first = await DB.startAuthChallenge(a, "source", "proof-1");
  const second = await DB.startAuthChallenge(a, "source", "proof-2");
  assert.deepEqual((await DB.openAuthChallenges(a)).map((c) => c.proof).sort(), ["proof-1", "proof-2"]);
  assert.ok(await DB.spendAuthChallenge(a, second));
  assert.ok(!(await DB.spendAuthChallenge(a, second)));
  assert.ok(await DB.spendAuthChallenge(a, first));

  const token = await DB.mintSessionToken(a);
  assert.equal((await DB.resolveSessionToken(token))?.id, a);

  assert.equal(await DB.bumpCounter(`init:pk:${a}`, 60), 1);
  assert.equal(await DB.bumpCounter(`init:pk:${a}`, 60), 2);
  await DB.clearCounter(`init:pk:${a}`);

  await DB.deleteUser(a);
});

test.after(closePg);
