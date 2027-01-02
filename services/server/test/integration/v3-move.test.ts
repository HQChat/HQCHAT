// An account made before protocol v3 moves to its key's v3 id at the key's
// first v3 sign-in (011_v3_moves.sql, users.ensureUser): handle, friendships,
// invites, blocks and reports follow it; what only the old id could use goes.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { DB } from "../../src/server/db/api";
import { one, q } from "../../src/server/db/pg";
import { createUser, testIdentity } from "../helpers/fixtures";
import { closePg, requirePg } from "../pg-helper";

test.before(requirePg);

const tag = () => crypto.randomBytes(4).toString("hex");
const randomKey = () => crypto.randomBytes(64).toString("hex");
/** The v2 rule: sha256 of the lowercase hex key. */
const v2Id = (pk: string) => crypto.createHash("sha256").update(pk, "utf8").digest("hex");

/** A protocol v2 account, as the rows 001 to 009 left it. */
async function legacyUser(pk: string, username?: string): Promise<string> {
  const id = v2Id(pk);
  await q(`INSERT INTO users (id, identity_pk, username) VALUES ($1, $2, $3)`, [id, pk, username ?? null]);
  return id;
}

async function count(sql: string, params: unknown[]): Promise<number> {
  return (await one<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) x`, params))!.n;
}

test("the first v3 sign-in moves a v2 account, and only once", async () => {
  const pk = randomKey();
  const name = `mv_${tag()}`;
  const old = await legacyUser(pk, name);
  const friendV3 = await createUser(randomKey(), `mvb_${tag()}`);
  const friendV2 = await legacyUser(randomKey());
  const inviter = await createUser(randomKey());
  const blocked = await createUser(randomKey());
  const blocker = await createUser(randomKey());
  const exFriend = await createUser(randomKey());
  const { id, record } = testIdentity(pk);
  try {
    await DB.createFriendship(old, friendV3);
    await DB.createFriendship(old, friendV2);
    await DB.createFriendship(old, exFriend);
    const ended = await DB.removeFriendship(old, exFriend);
    const before = (await DB.getFriendsList(friendV3)).find((f) => f.id === old)!;
    await q(`INSERT INTO invites (to_id, from_id) VALUES ($1, $2)`, [old, inviter]);
    await DB.block(old, blocked);
    await DB.block(blocker, old);
    await DB.createReport({ reporterId: friendV3, reportedId: old, conversationId: before.convo_id, category: "spam" });
    await q(`INSERT INTO prekeys_onetime (id, key_id, prekey) VALUES ($1, 1, 'aa')`, [old]);
    await q(`INSERT INTO sessions (token_hash, id, expires_at) VALUES ($1, $2, now() + interval '1 day')`, [
      tag(),
      old,
    ]);

    const moved = await DB.ensureUser(id, record);
    assert.ok(moved, "the account moved");
    assert.equal(moved.from, old);
    assert.deepEqual([...moved.friends].sort(), [friendV3, friendV2].sort(), "every friend is told");

    assert.equal(await one(`SELECT 1 FROM users WHERE id = $1`, [old]), null, "the v2 id is gone");
    assert.equal(await DB.getUsername(id), name, "the handle followed");
    assert.equal(await DB.getIdByUsername(name), id);
    assert.equal(await DB.currentId(old), id, "BOT_ID and the like resolve through the move");
    assert.equal(await DB.currentId("ab".repeat(32)), null);
    assert.equal(await DB.legacyId(id), old);

    const after = (await DB.getFriendsList(friendV3)).find((f) => f.id === id);
    assert.ok(after, "the friend sees the new id");
    assert.equal(after.was, old, "and the id it replaces");
    assert.notEqual(after.convo_id, before.convo_id, "under new topics");
    assert.notEqual(after.handshake_id, before.handshake_id);
    assert.ok(!(await DB.getFriendsList(friendV3)).some((f) => f.id === old));
    assert.ok(await DB.areFriends(id, friendV2), "a friend still on v2 too, sorted either way");

    assert.deepEqual(
      (await DB.reportableMembers(before.convo_id)).sort(),
      [id, friendV3].sort(),
      "the conversation from before the move stays reportable",
    );
    assert.deepEqual((await DB.reportableMembers(ended!.convoId)).sort(), [id, exFriend].sort());
    assert.equal(await count(`SELECT 1 FROM invites WHERE to_id = $1 AND from_id = $2`, [id, inviter]), 1);
    assert.ok(await DB.isBlocked(id, blocked));
    assert.ok(await DB.isBlocked(blocker, id));
    assert.equal(await count(`SELECT 1 FROM reports WHERE reported_id = $1`, [id]), 1);
    assert.equal(await count(`SELECT 1 FROM prekeys_onetime WHERE id = $1`, [old]), 0);
    assert.equal(await count(`SELECT 1 FROM sessions WHERE id = $1`, [old]), 0);

    assert.equal(await DB.ensureUser(id, record), null, "a second sign-in finds nothing to move");
  } finally {
    for (const u of [id, friendV3, friendV2, inviter, blocked, blocker, exFriend]) await DB.deleteUser(u);
    await q(`DELETE FROM reports WHERE reported_id = ANY($1::text[])`, [[id, old]]);
    await q(`DELETE FROM blocks WHERE blocked_id = ANY($1::text[])`, [[id, old]]);
  }
});

test("a moved account keeps its group invitations and leaves the groups its old id was in", async () => {
  // A group is believed through sealed messages naming ids, and nothing ever
  // named the new id: the old id's memberships end as for a deleted account.
  // An invitation waits for an answer, and follows the account as a friend
  // invite does.
  const pk = randomKey();
  const old = await legacyUser(pk, `mvg_${tag()}`);
  const admin = await createUser(randomKey(), `mvh_${tag()}`);
  const { id, record } = testIdentity(pk);
  const groups: string[] = [];
  try {
    await DB.createFriendship(admin, old);
    for (let i = 0; i < 2; i++) {
      const made = await DB.createGroup(admin, 50);
      assert.ok(made !== "limit");
      groups.push(made.id);
      assert.equal((await DB.inviteToGroup(admin, made.id, old, 1, 32)).outcome, "invited");
    }
    const [joined, invited] = groups as [string, string];
    assert.equal((await DB.acceptGroupInvite(old, joined, 50)).outcome, "accepted");
    const before = (await DB.listGroups(admin)).groups.find((g) => g.id === joined)!;

    const moved = await DB.ensureUser(id, record);
    assert.ok(moved, "the account moved");

    const after = (await DB.listGroups(admin)).groups.find((g) => g.id === joined)!;
    assert.deepEqual([after.version, after.members.map((m) => m.id)], [3, [admin]]);
    assert.deepEqual(
      moved.groups.retired.map((r) => `${r.userId} ${r.mailboxId}`).sort(),
      before.members.map((m) => `${m.id} ${m.mailbox_id}`).sort(),
      "the mailboxes the old id knew are retired",
    );
    assert.deepEqual(moved.groups.notify, [admin]);
    assert.equal(await count(`SELECT 1 FROM group_members WHERE user_id = ANY($1::text[])`, [[old, id]]), 0);
    assert.equal(await count(`SELECT 1 FROM group_invites WHERE to_id = $1`, [old]), 0);
    assert.deepEqual(
      (await DB.listGroups(id)).invites.map((i) => [i.group, i.from]),
      [[invited, admin]],
    );
  } finally {
    await q(`DELETE FROM groups WHERE id = ANY($1::text[])`, [groups]);
    for (const u of [id, admin]) await DB.deleteUser(u);
  }
});

test("a friendship between an account's old id and its new one does not stop the move", async () => {
  // The row an earlier server wrote when it was told the helper bot's next
  // id before the bot had signed in under it. Moved as the others are, it
  // would make the account its own friend, which the table refuses.
  const pk = randomKey();
  const old = await legacyUser(pk, `mvs_${tag()}`);
  const friend = await createUser(randomKey());
  const { id, record } = testIdentity(pk);
  try {
    await DB.createFriendship(old, friend);
    await DB.createFriendship(old, id);

    const moved = await DB.ensureUser(id, record);
    assert.ok(moved, "the account moved");
    assert.deepEqual(moved.friends, [friend], "only a friend is told");
    assert.deepEqual(
      (await DB.getFriendsList(id)).map((f) => f.id),
      [friend],
    );
    assert.equal(await count(`SELECT 1 FROM friendships WHERE id_lo = $1 OR id_hi = $1`, [old]), 0);
    assert.equal(await count(`SELECT 1 FROM ended_friendships WHERE id_lo = id_hi`, []), 0);
    assert.equal(
      await count(`SELECT 1 FROM ended_friendships WHERE id_lo = $1 OR id_hi = $1`, [id]),
      1,
      "the friend's old conversation stays reportable, the account's with itself is not kept",
    );
  } finally {
    for (const u of [id, friend]) await DB.deleteUser(u);
  }
});

test("rows that name both of an account's ids go with the move, a report without its reporter", async () => {
  const pk = randomKey();
  const old = await legacyUser(pk);
  const { id, record } = testIdentity(pk);
  const convo = crypto.randomBytes(32).toString("hex");
  const [lo, hi] = [old, id].sort() as [string, string];
  try {
    await q(
      `INSERT INTO ended_friendships (convo_id, id_lo, id_hi, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`,
      [convo, lo, hi],
    );
    await q(`INSERT INTO invites (to_id, from_id) VALUES ($1, $2), ($2, $1)`, [old, id]);
    await DB.block(old, id);
    await DB.block(id, old);
    await DB.createReport({ reporterId: old, reportedId: id, conversationId: convo, category: "spam" });
    await DB.createReport({ reporterId: id, reportedId: old, conversationId: convo, category: "other" });

    assert.ok(await DB.ensureUser(id, record), "the account moved");

    assert.equal(await count(`SELECT 1 FROM ended_friendships WHERE convo_id = $1`, [convo]), 0);
    assert.equal(
      await count(`SELECT 1 FROM invites WHERE to_id = ANY($1::text[]) OR from_id = ANY($1::text[])`, [[old, id]]),
      0,
    );
    assert.equal(
      await count(`SELECT 1 FROM blocks WHERE blocker_id = ANY($1::text[]) OR blocked_id = ANY($1::text[])`, [
        [old, id],
      ]),
      0,
    );
    assert.equal(await count(`SELECT 1 FROM reports WHERE reported_id = $1 AND reporter_id IS NULL`, [id]), 2);
    assert.equal(await count(`SELECT 1 FROM reports WHERE reported_id = $1 OR reporter_id = $1`, [old]), 0);
  } finally {
    await DB.deleteUser(id);
    await q(`DELETE FROM reports WHERE conversation_id = $1`, [convo]);
  }
});

test("what the new id already has is kept once when the old id's rows arrive", async () => {
  const pk = randomKey();
  const old = await legacyUser(pk);
  const friend = await createUser(randomKey());
  const inviter = await createUser(randomKey());
  const invited = await createUser(randomKey());
  const blocker = await createUser(randomKey());
  const blocked = await createUser(randomKey());
  const admin = await createUser(randomKey());
  const { id, record } = testIdentity(pk);
  const groups: string[] = [];
  try {
    const made = await DB.createGroup(admin, 50);
    assert.ok(made !== "limit");
    groups.push(made.id);
    for (const me of [old, id]) {
      await DB.createFriendship(me, friend);
      await q(`INSERT INTO invites (to_id, from_id) VALUES ($1, $2), ($3, $1)`, [me, inviter, invited]);
      await DB.block(blocker, me);
      await DB.block(me, blocked);
      await q(`INSERT INTO group_invites (group_id, to_id, from_id) VALUES ($1, $2, $3)`, [made.id, me, admin]);
    }
    const topics = async () => (await DB.getFriendsList(friend)).find((f) => f.id === id)?.convo_id;
    const before = await topics();
    const oldConvo = (await DB.getFriendsList(friend)).find((f) => f.id === old)!.convo_id;

    const moved = await DB.ensureUser(id, record);
    assert.ok(moved, "the account moved");
    assert.deepEqual(moved.friends, [friend]);

    assert.equal(await count(`SELECT 1 FROM friendships WHERE id_lo = $1 OR id_hi = $1`, [id]), 1);
    assert.equal(await topics(), before, "the friendship the new id had keeps its topics");
    assert.deepEqual((await DB.reportableMembers(oldConvo)).sort(), [id, friend].sort());
    assert.equal(await count(`SELECT 1 FROM invites WHERE to_id = $1 AND from_id = $2`, [id, inviter]), 1);
    assert.equal(await count(`SELECT 1 FROM invites WHERE to_id = $1 AND from_id = $2`, [invited, id]), 1);
    assert.equal(await count(`SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2`, [blocker, id]), 1);
    assert.equal(await count(`SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = $2`, [id, blocked]), 1);
    assert.equal(await count(`SELECT 1 FROM group_invites WHERE group_id = $1 AND to_id = $2`, [made.id, id]), 1);
    for (const table of ["invites", "group_invites"]) {
      assert.equal(await count(`SELECT 1 FROM ${table} WHERE to_id = $1`, [old]), 0, table);
    }
    assert.equal(await count(`SELECT 1 FROM invites WHERE from_id = $1`, [old]), 0);
    assert.equal(await count(`SELECT 1 FROM blocks WHERE blocker_id = $1 OR blocked_id = $1`, [old]), 0);
  } finally {
    await q(`DELETE FROM groups WHERE id = ANY($1::text[])`, [groups]);
    for (const u of [id, friend, inviter, invited, blocker, blocked, admin]) await DB.deleteUser(u);
    await q(`DELETE FROM blocks WHERE blocked_id = $1`, [id]);
  }
});

test("a key with no v2 account starts a new one", async () => {
  const { id, record } = testIdentity(randomKey());
  try {
    assert.equal(await DB.ensureUser(id, record), null);
    assert.equal(await DB.legacyId(id), null);
  } finally {
    await DB.deleteUser(id);
  }
});

test("a ban from before v3 follows the key", async () => {
  const pk = randomKey();
  const old = await legacyUser(pk, `mvx_${tag()}`);
  const { id, record } = testIdentity(pk);
  try {
    await DB.banUser(old);
    assert.ok(await DB.isBanned(id, pk), "the v3 id of a banned v2 key is banned");
    assert.ok(!(await DB.isBanned(id)), "the id alone was never banned");
    await assert.rejects(DB.ensureUser(id, record), /BANNED/);
    assert.equal(await one(`SELECT 1 FROM users WHERE id = $1`, [id]), null, "nothing was recorded");
  } finally {
    await DB.unbanUser(old);
  }
});

test.after(closePg);
