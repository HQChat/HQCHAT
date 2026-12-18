// Prekey storage (003_prekeys.sql, 010_protocol_v3.sql) — the ephemeral half
// of the initial key agreement. See the migrations for why it exists; these
// tests pin the properties the protocol actually depends on:
//
//   1. a one-time key is claimed EXACTLY once, even when two initiators race —
//      two peers deriving roots from the same "one-time" secret is the whole
//      failure this tier exists to prevent;
//   2. an exhausted pool falls back to the medium-term key rather than failing,
//      so a popular account never becomes unreachable;
//   3. a claim names a period and gets that period's key, with its path, or
//      nothing; periods before the kept window are dropped;
//   4. deleting an account leaves no prekey row behind (the account-delete e2e
//      asserts a total purge, and that assertion is App Store evidence).

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { DB } from "../../src/server/db/api";
import { q } from "../../src/server/db/pg";
import { createUser } from "../helpers/fixtures";
import { closePg, requirePg } from "../pg-helper";

test.before(requirePg);

// As in db-full-size-key.test.ts: the literal rather than an import, because
// test/reference/protocol/hqc.ts loads a native library built for one platform.
const PUBLIC_KEY_BYTES = 7237;

/** A key of exactly the size the wire carries, random so it cannot compress. */
const bigPk = () => crypto.randomBytes(PUBLIC_KEY_BYTES).toString("hex");
const tag = () => crypto.randomBytes(4).toString("hex");

/** An account named by its id. Prekeys are the one tier that still stores
 *  full keys — they ARE key material — but the account they belong to is
 *  named by its id like everything else. */
async function account(prefix: string): Promise<string> {
  return await createUser(bigPk(), `${prefix}_${tag()}`);
}

/** A medium-term key for `index`, with a path. The API checks paths against
 *  the owner's root before storing; storage only keeps them. */
function mediumKey(index: number) {
  return { index, prekey: bigPk(), path: Array.from({ length: 9 }, () => crypto.randomBytes(32).toString("hex")) };
}

test("a bundle round-trips and one-time keys drain before the medium-term one", async () => {
  const id = await account("pre_a");

  const medium = mediumKey(0);
  const oneTime = [0, 1, 2].map((keyId) => ({ id: keyId, prekey: bigPk() }));
  await DB.putPrekeyBundle(id, [medium], oneTime, 0);

  assert.equal(await DB.countOneTimePrekeys(id), 3, "all three one-time keys stored");
  assert.equal(await DB.maxOneTimePrekeyId(id), 2, "highest id is reported for replenishment");

  // Every claim carries the medium-term key AND a one-time key while the pool
  // has one. Both, not one or the other: the initial root mixes identity,
  // medium-term and (when available) one-time, so serving only one would
  // silently change which root the two sides derive.
  for (const expected of oneTime) {
    const claimed = await DB.claimPrekey(id, 0);
    assert.deepEqual(claimed?.medium, medium, "the medium-term key and its path come with every claim");
    assert.equal(claimed?.oneTime?.id, expected.id, "drained in id order");
    assert.equal(claimed?.oneTime?.prekey, expected.prekey, "a full-size key survives the round-trip");
  }
  assert.equal(await DB.countOneTimePrekeys(id), 0, "the pool is empty");

  // Property 2: exhaustion degrades to the medium-term key alone, it does not fail.
  const fallback = await DB.claimPrekey(id, 0);
  assert.equal(fallback?.oneTime, null, "no one-time key is left to give");
  assert.deepEqual(fallback?.medium, medium, "…but the bundle is still usable");

  // And the medium-term key is reusable — that is the point of the tier.
  assert.deepEqual((await DB.claimPrekey(id, 0))?.medium, medium, "medium-term key is not consumed");

  await DB.deleteUser(id);
});

test("a one-time prekey cannot be claimed twice, even by concurrent initiators", async () => {
  const id = await account("pre_race");

  // No medium-term fallback would muddy the result, so publish one that is
  // obviously distinguishable from every one-time key.
  const medium = mediumKey(0);
  const POOL = 8;
  const oneTime = Array.from({ length: POOL }, (_, id) => ({ id, prekey: bigPk() }));
  await DB.putPrekeyBundle(id, [medium], oneTime, 0);

  // More claimants than keys: the surplus must land on the medium-term key, and
  // no one-time key may be handed out twice. `FOR UPDATE SKIP LOCKED` is what
  // makes the losers of a race take the NEXT row instead of blocking on the
  // same one and then re-reading a deleted tuple.
  const claims = await Promise.all(Array.from({ length: POOL + 4 }, () => DB.claimPrekey(id, 0)));

  assert.ok(
    claims.every((c) => c?.medium.prekey === medium.prekey),
    "every claim carried the bundle",
  );
  const served = claims.map((c) => c?.oneTime).filter(Boolean) as Array<{ id: number; prekey: string }>;
  assert.equal(served.length, POOL, "exactly the pool size was served as one-time");
  assert.equal(claims.length - served.length, 4, "the surplus got the medium-term key alone");

  assert.equal(new Set(served.map((s) => s.id)).size, POOL, "no one-time id was served twice");
  assert.equal(new Set(served.map((s) => s.prekey)).size, POOL, "no one-time key material was served twice");
  assert.equal(await DB.countOneTimePrekeys(id), 0);

  await DB.deleteUser(id);
});

test("replenishment is additive and idempotent, never clobbering unclaimed keys", async () => {
  const id = await account("pre_top");

  const first = [0, 1].map((keyId) => ({ id: keyId, prekey: bigPk() }));
  await DB.putPrekeyBundle(id, [mediumKey(0)], first, 0);

  // A second upload tops the pool up rather than replacing it. Replacing would
  // strand a peer that had already claimed a key whose secret got dropped.
  const second = [2, 3].map((keyId) => ({ id: keyId, prekey: bigPk() }));
  await DB.putPrekeyBundle(id, [], second, 0);
  assert.equal(await DB.countOneTimePrekeys(id), 4, "both batches are present");

  // A retried upload (same ids) must not duplicate or overwrite.
  await DB.putPrekeyBundle(id, [], second, 0);
  assert.equal(await DB.countOneTimePrekeys(id), 4, "a repeated upload is a no-op");
  const claimed = await DB.claimPrekey(id, 0);
  assert.equal(claimed?.oneTime?.prekey, first[0]!.prekey, "the original key material is intact");

  await DB.deleteUser(id);
});

test("medium-term keys are kept by period, and periods before the window go", async () => {
  const id = await account("pre_period");
  const [p0, p1, p2] = [mediumKey(0), mediumKey(1), mediumKey(2)];
  await DB.putPrekeyBundle(id, [p0, p1], [], 0);
  assert.deepEqual((await DB.claimPrekey(id, 1))?.medium, p1, "each period serves its own key");
  assert.equal(await DB.claimPrekey(id, 2), null, "a period not published yields nothing");

  // The next upload moves the window: period 0 is past, so it is dropped.
  await DB.putPrekeyBundle(id, [p2], [], 1);
  assert.equal(await DB.claimPrekey(id, 0), null, "a past period is gone");
  assert.deepEqual((await DB.claimPrekey(id, 1))?.medium, p1, "the previous period stays");
  assert.deepEqual((await DB.claimPrekey(id, 2))?.medium, p2);

  // A period uploaded again keeps the newest upload.
  const again = mediumKey(2);
  await DB.putPrekeyBundle(id, [again], [], 1);
  assert.deepEqual((await DB.claimPrekey(id, 2))?.medium, again);

  await DB.deleteUser(id);
});

test("an account with no published bundle yields nothing rather than throwing", async () => {
  const id = await account("pre_none");
  assert.equal(await DB.claimPrekey(id, 0), null, "no bundle is a null, not an error");
  assert.equal(await DB.countOneTimePrekeys(id), 0);
  assert.equal(await DB.maxOneTimePrekeyId(id), null);
  // A one-time key without a medium-term one is NOT a usable bundle — the
  // initiator could not derive the same root as the responder from it.
  // `key_id`, not `id`: the account's identifier took the name `id` in 004, so
  // the client's own index for the prekey was renamed out of the way.
  await q(`INSERT INTO prekeys_onetime (id, key_id, prekey) VALUES ($1, 0, $2)`, [id, bigPk()]);
  assert.equal(await DB.claimPrekey(id, 0), null, "a one-time key alone is not a bundle");
  // And the refusal did not CONSUME it. The medium-term check comes before the
  // DELETE precisely so an account that cannot serve a bundle does not burn its
  // pool answering claims it can never satisfy.
  assert.equal(await DB.countOneTimePrekeys(id), 1, "the one-time key was not consumed");
  await DB.deleteUser(id);
});

test("deleting an account purges both prekey tiers", async () => {
  const id = await account("pre_del");
  await DB.putPrekeyBundle(
    id,
    [mediumKey(0)],
    [0, 1, 2].map((keyId) => ({ id: keyId, prekey: bigPk() })),
    0,
  );

  await DB.deleteUser(id);

  // Asserted against the tables directly, not through the read path: the point
  // is that no ROW survives, and a bug in a getter would otherwise hide a bug in
  // the delete.
  for (const table of ["prekeys_medium", "prekeys_onetime"]) {
    const { rows } = await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id]);
    assert.equal(rows[0]?.n, 0, `${table} has no row for the deleted account`);
  }
});

test.after(closePg);
