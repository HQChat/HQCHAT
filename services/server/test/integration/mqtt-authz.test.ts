// Who may publish into whose inbox, answered from a real database.
//
// An inbox takes one kind of frame: the first of a session. A session starts
// from the other side's prekeys, so the rule is the one a prekey claim has:
// a friend, or a member of a group the two share with no block between them.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { test } from "node:test";
import { setLogLevel } from "@hqchat/common/logger";
import { createAuthHandler } from "../../src/server/auth";
import { DB } from "../../src/server/db/api";
import { q } from "../../src/server/db/pg";
import { createUser } from "../helpers/fixtures";
import { call } from "../helpers/http";
import { closePg, requirePg } from "../pg-helper";

test.before(requirePg);

setLogLevel("silent");

const handler = createAuthHandler();
const created: string[] = [];

async function account(): Promise<string> {
  const id = await createUser(crypto.randomBytes(32).toString("hex"));
  created.push(id);
  return id;
}

async function befriend(a: string, b: string): Promise<void> {
  await DB.invite(a, b);
  assert.equal(await DB.acceptInvite(a, b, 150), "accepted");
}

/** A group `admin` made, with `members` in it; each is a friend of the admin. */
async function group(admin: string, members: string[]): Promise<void> {
  const made = await DB.createGroup(admin, 50);
  assert.notEqual(made, "limit");
  if (made === "limit") return;
  let version = made.version;
  for (const member of members) {
    const invited = await DB.inviteToGroup(admin, made.id, member, version, 32);
    assert.equal(invited.outcome, "invited");
    const joined = await DB.acceptGroupInvite(member, made.id, 50);
    assert.equal(joined.outcome, "accepted");
    if (joined.outcome === "accepted") version = joined.group.version;
  }
}

async function mayPublish(sender: string, owner: string): Promise<boolean> {
  const r = await call(handler, "POST", "/mqtt/authz", {
    body: { clientid: sender, topic: `u/${owner}/inbox`, action: "publish" },
  });
  assert.equal(r.status, 200);
  return r.body.result === "allow";
}

test.after(async () => {
  await q(`DELETE FROM users WHERE id = ANY($1::text[])`, [created]);
  await closePg();
});

test("friends reach each other's inbox; a stranger reaches neither", async () => {
  const [a, b, stranger] = [await account(), await account(), await account()];
  await befriend(a, b);
  assert.equal(await mayPublish(a, b), true);
  assert.equal(await mayPublish(b, a), true);
  assert.equal(await mayPublish(stranger, a), false);
  assert.equal(await mayPublish(a, stranger), false);
});

test("an invitation that was not accepted opens nothing", async () => {
  const [a, b] = [await account(), await account()];
  await DB.invite(a, b);
  assert.equal(await mayPublish(a, b), false);
  assert.equal(await mayPublish(b, a), false);
});

test("blocking a friend, which ends the friendship, closes the inbox both ways", async () => {
  const [a, b] = [await account(), await account()];
  await befriend(a, b);
  // What POST /friends/block does to the two rows.
  await DB.block(a, b);
  await DB.removeFriendship(a, b);
  assert.equal(await mayPublish(b, a), false);
  assert.equal(await mayPublish(a, b), false);
});

test("members of one group reach each other without being friends, until one blocks the other", async () => {
  const [admin, b, c] = [await account(), await account(), await account()];
  await befriend(admin, b);
  await befriend(admin, c);
  assert.equal(await mayPublish(b, c), false, "friends of a friend are strangers");
  await group(admin, [b, c]);
  assert.equal(await mayPublish(b, c), true);
  assert.equal(await mayPublish(c, b), true);
  await DB.block(c, b);
  assert.equal(await mayPublish(b, c), false);
  assert.equal(await mayPublish(c, b), false);
  assert.equal(await mayPublish(admin, c), true, "the block is between two members only");
});

test("an account that does not exist reaches nobody and is reached by nobody", async () => {
  const a = await account();
  const nobody = crypto.randomBytes(32).toString("hex");
  assert.equal(await mayPublish(nobody, a), false);
  assert.equal(await mayPublish(a, nobody), false);
});
