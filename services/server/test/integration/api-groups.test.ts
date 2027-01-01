// The group roster: who is in which group, who may change it, and what the
// broker is told when it changes.
//
// The roster is for routing only. Clients believe a new member when the
// admin's sealed message names them, so nothing here is cryptographic; what
// these tests pin is the order of changes (the version), the limits, and that
// a member who is gone cannot write into anyone's mailbox.
//
// EMQX is stubbed and its calls recorded, as in api-graph.test.ts: on a
// removal the broker call is the behaviour. The database is real.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import Module from "node:module";
import { test } from "node:test";
import { setLogLevel } from "@hqchat/common/logger";
import { q, sweepExpired } from "../../src/server/db/pg";
import { call as request } from "../helpers/http";
import { closePg, requirePg } from "../pg-helper";

test.before(requirePg);

setLogLevel("silent");

// --- the broker double ------------------------------------------------------------

interface EmqxCall {
  fn: string;
  args: unknown[];
}

const emqxCalls: EmqxCall[] = [];

const emqxPath = require.resolve("../../src/server/emqx");
const REAL_EMQX = require(emqxPath); // captured before the stub displaces it

const record =
  (fn: string) =>
  async (...args: unknown[]) => {
    emqxCalls.push({ fn, args });
    return undefined as any;
  };

const emqxStub = {
  EMQX: {
    get enabled() {
      return true;
    },
    kick: record("kick"),
    unsubscribe: record("unsubscribe"),
    revokeTopic: record("revokeTopic"),
    revokeFriendshipTopics: record("revokeFriendshipTopics"),
    revokeMailboxes: record("revokeMailboxes"),
    notifyGraphChanged: record("notifyGraphChanged"),
  },
};
{
  const m = new Module(emqxPath, module);
  m.filename = emqxPath;
  m.loaded = true;
  m.exports = emqxStub;
  require.cache[emqxPath] = m;
}

// Required AFTER the stub, so the handler closes over it.
const { createApiHandler } = require("../../src/server/api") as typeof import("../../src/server/api");
const { DB } = require("../../src/server/db/api") as typeof import("../../src/server/db/api");
const { currentPeriod, TestSchedule, testIdentity } =
  require("../helpers/fixtures") as typeof import("../helpers/fixtures");

// --- harness -----------------------------------------------------------------------

const handler = createApiHandler();

const call = (method: string, path: string, body?: unknown, token?: string) =>
  request(handler, method, path, { body, ...(token ? { token } : {}) });

const created: string[] = [];

interface Account {
  id: string;
  token: string;
  username: string;
}

async function account(opts: { named?: boolean } = {}): Promise<Account> {
  const { id, record: identity } = testIdentity(crypto.randomBytes(64).toString("hex"));
  const username = `g${crypto.randomBytes(6).toString("hex")}`;
  await DB.ensureUser(id, identity);
  if (opts.named !== false) await DB.setUsername(id, username);
  created.push(id);
  return { id, token: await DB.mintSessionToken(id), username };
}

/** An account with a prekey bundle on file: a medium-term key and one one-time key. */
async function keyed(): Promise<Account> {
  const schedule = new TestSchedule();
  const { id, record: identity } = testIdentity(crypto.randomBytes(64).toString("hex"), schedule.root);
  const username = `g${crypto.randomBytes(6).toString("hex")}`;
  await DB.ensureUser(id, identity);
  await DB.setUsername(id, username);
  created.push(id);
  const token = await DB.mintSessionToken(id);
  const oneTime = [{ id: 1, prekey: "b1".repeat(7237) }];
  const up = await call("POST", "/prekeys", { medium: [schedule.entry(currentPeriod())], oneTime }, token);
  assert.equal(up.status, 200, up.text);
  return { id, token, username };
}

/** What `who` gets when it claims `peer`'s prekeys: the status and the error, if any. */
async function claim(who: Account, peer: Account): Promise<[number, string | undefined]> {
  const res = await call("POST", "/prekeys/claim", { peer: peer.id }, who.token);
  return [res.status, res.body?.error];
}

const hex64 = () => crypto.randomBytes(32).toString("hex");
const HEX64 = /^[0-9a-f]{64}$/;

interface Member {
  id: string;
  username: string | null;
  mailbox_id: string;
}
interface Group {
  id: string;
  version: number;
  admin: string | null;
  members: Member[];
  invited?: Array<{ id: string; username: string | null; sent_at: number }>;
}
interface Invitation {
  group: string;
  from: string;
  members: number;
  sent_at: number;
}

async function listed(who: Account): Promise<{ groups: Group[]; invites: Invitation[] }> {
  const res = await call("GET", "/groups", undefined, who.token);
  assert.equal(res.status, 200, res.text);
  return res.body;
}

/** The group as `who` is shown it, or undefined when it is not. */
async function view(who: Account, gid: string): Promise<Group | undefined> {
  return (await listed(who)).groups.find((g) => g.id === gid);
}

async function version(gid: string): Promise<number> {
  const res = await q<{ version: number }>(`SELECT version FROM groups WHERE id = $1`, [gid]);
  return res.rows[0]!.version;
}

async function create(admin: Account): Promise<string> {
  const res = await call("POST", "/groups/create", {}, admin.token);
  assert.equal(res.status, 200, res.text);
  return res.body.group.id;
}

/** Makes `who` a friend of the admin, invites them and has them accept. */
async function join(admin: Account, gid: string, who: Account): Promise<void> {
  await DB.createFriendship(admin.id, who.id);
  const sent = await call(
    "POST",
    "/groups/invite",
    { group: gid, to: who.id, version: await version(gid) },
    admin.token,
  );
  assert.equal(sent.status, 200, sent.text);
  const res = await call("POST", "/groups/accept", { group: gid }, who.token);
  assert.equal(res.status, 200, res.text);
}

/** A group of `admin` and `others`, the broker calls made on the way forgotten. */
async function groupOf(admin: Account, ...others: Account[]): Promise<string> {
  const gid = await create(admin);
  for (const o of others) await join(admin, gid, o);
  emqxCalls.length = 0;
  return gid;
}

/** `n` groups that exist only as rows, each holding `who` and nobody else. */
async function fakeGroupsFor(who: Account, n: number): Promise<void> {
  await q(
    `WITH made AS (
       INSERT INTO groups (id, admin_id)
       SELECT md5(i::text || $1) || md5($1 || i::text), NULL FROM generate_series(1, $2) i
       RETURNING id
     )
     INSERT INTO group_members (group_id, user_id, mailbox_id)
     SELECT id, $1, md5(id || 'a') || md5(id || 'b') FROM made`,
    [who.id, n],
  );
}

/** `n` members of `gid` that exist only as rows. */
async function fakeMembers(gid: string, n: number): Promise<void> {
  await q(
    `INSERT INTO group_members (group_id, user_id, mailbox_id)
     SELECT $1, md5(i::text || $1) || md5($1 || i::text), md5(i::text || 'm' || $1) || md5($1 || 'm' || i::text)
       FROM generate_series(1, $2) i`,
    [gid, n],
  );
}

async function cleanup(): Promise<void> {
  emqxCalls.length = 0;
  if (!created.length) return;
  const ids = [...new Set(created)];
  for (const sql of [
    `DELETE FROM groups WHERE admin_id = ANY($1::text[])
        OR id IN (SELECT group_id FROM group_members WHERE user_id = ANY($1::text[]))
        OR id IN (SELECT group_id FROM group_invites WHERE to_id = ANY($1::text[]) OR from_id = ANY($1::text[]))`,
    `DELETE FROM sessions WHERE id = ANY($1::text[])`,
    `DELETE FROM prekeys_onetime WHERE id = ANY($1::text[])`,
    `DELETE FROM prekeys_medium WHERE id = ANY($1::text[])`,
    `DELETE FROM invites WHERE from_id = ANY($1::text[]) OR to_id = ANY($1::text[])`,
    `DELETE FROM friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`,
    `DELETE FROM ended_friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`,
    `DELETE FROM ended_group_members WHERE user_id = ANY($1::text[])`,
    `DELETE FROM reports WHERE reporter_id = ANY($1::text[]) OR reported_id = ANY($1::text[])`,
    `DELETE FROM blocks WHERE blocker_id = ANY($1::text[]) OR blocked_id = ANY($1::text[])`,
    `DELETE FROM banned_ids WHERE id = ANY($1::text[])`,
    `DELETE FROM users WHERE id = ANY($1::text[])`,
  ]) {
    await q(sql, [ids]);
  }
  await q(`DELETE FROM rate_counters WHERE key LIKE 'invite:day:%' OR key LIKE 'report:day:%'`);
  created.length = 0;
}

test.afterEach(cleanup);
test.after(async () => {
  await cleanup();
  await closePg();
});

const called = (fn: string) => emqxCalls.filter((c) => c.fn === fn);

/** Everyone nudged since the calls were last forgotten, sorted. */
const nudged = () => [...new Set(called("notifyGraphChanged").flatMap((c) => c.args[0] as string[]))].sort();

/** Every mailbox the broker was told to drop, as "owner mailbox", sorted. */
const revoked = () =>
  called("revokeMailboxes")
    .flatMap((c) => c.args[0] as Array<{ userId: string; mailboxId: string }>)
    .map((r) => `${r.userId} ${r.mailboxId}`)
    .sort();

const ids = (...who: Account[]) => who.map((w) => w.id).sort();

test("the stubbed broker client still matches the real one", () => {
  for (const fn of ["revokeMailboxes", "notifyGraphChanged"] as const) {
    assert.equal(typeof REAL_EMQX.EMQX[fn], "function", `EMQX.${fn} is gone`);
  }
});

// --- creating ------------------------------------------------------------------------

test("the creator of a group is its admin and its only member", async () => {
  const a = await account();
  const res = await call("POST", "/groups/create", {}, a.token);
  assert.equal(res.status, 200, res.text);
  const g: Group = res.body.group;
  assert.match(g.id, HEX64);
  assert.equal(g.version, 1);
  assert.equal(g.admin, a.id);
  assert.equal(g.members.length, 1);
  assert.equal(g.members[0]!.id, a.id);
  assert.equal(g.members[0]!.username, a.username);
  assert.match(g.members[0]!.mailbox_id, HEX64);
  assert.notEqual(g.members[0]!.mailbox_id, g.id);
  assert.deepEqual(g.invited, []);

  assert.deepEqual(await view(a, g.id), g, "GET /groups shows what the create answered");
  assert.deepEqual(nudged(), [a.id]);
});

test("the server never takes a name for a group", async () => {
  // The name is end-to-end encrypted in the admin's roster message. A column
  // for it here would be the server learning it.
  const cols = await q<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'groups' ORDER BY 1`,
  );
  assert.deepEqual(
    cols.rows.map((r) => r.column_name),
    ["admin_id", "created_at", "id", "version"],
  );
});

test("a user is in at most 50 groups", async () => {
  const a = await account();
  await fakeGroupsFor(a, 49);
  assert.equal((await call("POST", "/groups/create", {}, a.token)).status, 200);
  const res = await call("POST", "/groups/create", {}, a.token);
  assert.equal(res.status, 409, res.text);
  assert.deepEqual(res.body, { error: "GROUP_LIMIT", limit: 50 });
});

test("concurrent creates cannot take a user past 50 groups", async () => {
  // Two places left and a pool of three connections: checked outside the
  // account's lock, three creates at once all see room.
  const a = await account();
  await fakeGroupsFor(a, 48);
  const replies = await Promise.all(Array.from({ length: 10 }, () => call("POST", "/groups/create", {}, a.token)));
  assert.equal(replies.filter((r) => r.status === 200).length, 2, replies.map((r) => r.status).join(", "));
  assert.ok(replies.every((r) => r.status === 200 || (r.status === 409 && r.body.error === "GROUP_LIMIT")));
  assert.equal((await listed(a)).groups.length, 50);
});

// --- inviting ------------------------------------------------------------------------

test("the admin invites a friend, who is shown the invitation and nothing else", async () => {
  const [a, b] = [await account(), await account()];
  const gid = await groupOf(a);
  await DB.createFriendship(a.id, b.id);

  const res = await call("POST", "/groups/invite", { group: gid, to: b.username, version: 1 }, a.token);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { ok: true, version: 1 });

  const forB = await listed(b);
  assert.deepEqual(forB.groups, [], "an invitee is not a member: no mailbox ids yet");
  assert.equal(forB.invites.length, 1);
  const inv = forB.invites[0]!;
  assert.deepEqual({ group: inv.group, from: inv.from, members: inv.members }, { group: gid, from: a.id, members: 1 });
  assert.ok(Math.abs(inv.sent_at - Date.now()) < 60_000, "sent_at is milliseconds");

  const forA = (await view(a, gid))!;
  assert.equal(forA.version, 1, "an invitation changes nobody's membership");
  assert.deepEqual(
    forA.members.map((m) => m.id),
    [a.id],
  );
  assert.deepEqual(
    forA.invited!.map((i) => [i.id, i.username]),
    [[b.id, b.username]],
  );
  assert.deepEqual(nudged(), ids(a, b));
});

test("only the admin sees who is invited", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, c.id);
  await call("POST", "/groups/invite", { group: gid, to: c.id, version: 2 }, a.token);
  assert.equal((await view(a, gid))!.invited!.length, 1);
  assert.equal((await view(b, gid))!.invited, undefined);
});

test("inviting again is the same invitation", async () => {
  const [a, b] = [await account(), await account()];
  const gid = await groupOf(a);
  await DB.createFriendship(a.id, b.id);
  for (let i = 0; i < 2; i++) {
    const res = await call("POST", "/groups/invite", { group: gid, to: b.id, version: 1 }, a.token);
    assert.equal(res.status, 200, res.text);
  }
  assert.equal((await listed(b)).invites.length, 1);
  assert.equal((await view(a, gid))!.invited!.length, 1);
});

test("someone already in the group is not invited", async () => {
  const [a, b] = [await account(), await account()];
  const gid = await groupOf(a, b);
  for (const to of [b.id, a.id]) {
    const res = await call("POST", "/groups/invite", { group: gid, to, version: 2 }, a.token);
    assert.equal(res.status, 409, res.text);
    assert.equal(res.body.error, "ALREADY_MEMBER");
  }
});

test("an invitee must be a friend of the admin", async () => {
  const [a, stranger] = [await account(), await account()];
  const gid = await groupOf(a);
  for (const to of [stranger.id, stranger.username, hex64(), "nobody-holds-this-handle"]) {
    const res = await call("POST", "/groups/invite", { group: gid, to, version: 1 }, a.token);
    assert.equal(res.status, 403, res.text);
    assert.deepEqual(res.body, { error: "NOT_FRIENDS" });
  }
  assert.deepEqual((await listed(stranger)).invites, []);
  assert.deepEqual(nudged(), [], "nobody is told of an invitation that was not made");
});

test("a block in either direction refuses the invitation, as a stranger is refused", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a);
  // A block ends the friendship, so both rows together only come from the
  // bot's direct friendship or a race; the invitation must hold either way.
  await DB.createFriendship(a.id, b.id);
  await DB.createFriendship(a.id, c.id);
  await DB.block(a.id, b.id);
  await DB.block(c.id, a.id);
  for (const to of [b, c]) {
    const res = await call("POST", "/groups/invite", { group: gid, to: to.id, version: 1 }, a.token);
    assert.equal(res.status, 403, res.text);
    assert.deepEqual(res.body, { error: "NOT_FRIENDS" });
    assert.deepEqual((await listed(to)).invites, []);
  }
});

test("an admin without a username invites nobody", async () => {
  const [a, b] = [await account({ named: false }), await account()];
  const gid = await groupOf(a);
  await DB.createFriendship(a.id, b.id);
  const res = await call("POST", "/groups/invite", { group: gid, to: b.id, version: 1 }, a.token);
  assert.equal(res.status, 403, res.text);
  assert.equal(res.body.error, "USERNAME_REQUIRED");
  assert.deepEqual((await listed(b)).invites, []);
});

test("an invitee without a username joins once they have one", async () => {
  const [a, b] = [await account(), await account({ named: false })];
  const gid = await groupOf(a);
  await DB.createFriendship(a.id, b.id);
  assert.equal((await call("POST", "/groups/invite", { group: gid, to: b.id, version: 1 }, a.token)).status, 200);

  const refused = await call("POST", "/groups/accept", { group: gid }, b.token);
  assert.equal(refused.status, 403, refused.text);
  assert.equal(refused.body.error, "USERNAME_REQUIRED");
  assert.equal((await listed(b)).invites.length, 1, "the invitation waits");

  await DB.setUsername(b.id, b.username);
  assert.equal((await call("POST", "/groups/accept", { group: gid }, b.token)).status, 200);
});

test("group invitations and friend invites share one daily allowance", async () => {
  const a = await account();
  const gid = await groupOf(a);
  const friends = [await account(), await account()];
  for (const f of friends) await DB.createFriendship(a.id, f.id);

  const first = await call("POST", "/groups/invite", { group: gid, to: friends[0]!.id, version: 1 }, a.token);
  assert.equal(first.status, 200, first.text);
  for (let i = 0; i < 19; i++) {
    const s = await account();
    assert.equal((await call("POST", "/friends/invite", { to: s.id }, a.token)).status, 200, `friend invite ${i}`);
  }
  const friendInvite = await call("POST", "/friends/invite", { to: (await account()).id }, a.token);
  assert.equal(friendInvite.status, 429, friendInvite.text);
  const groupInvite = await call("POST", "/groups/invite", { group: gid, to: friends[1]!.id, version: 1 }, a.token);
  assert.equal(groupInvite.status, 429, groupInvite.text);
  assert.deepEqual(groupInvite.body, { error: "RATE_LIMITED", limit: 20 });
  assert.deepEqual((await listed(friends[1]!)).invites, []);
});

test("members and pending invitations together never exceed 32", async () => {
  const a = await account();
  const gid = await groupOf(a);
  const [b, c] = [await account(), await account()];
  await DB.createFriendship(a.id, b.id);
  await DB.createFriendship(a.id, c.id);
  await fakeMembers(gid, 29);
  await q(`INSERT INTO group_invites (group_id, to_id, from_id) VALUES ($1, $2, $3)`, [gid, hex64(), a.id]);

  const last = await call("POST", "/groups/invite", { group: gid, to: b.id, version: 1 }, a.token);
  assert.equal(last.status, 200, last.text);
  const over = await call("POST", "/groups/invite", { group: gid, to: c.id, version: 1 }, a.token);
  assert.equal(over.status, 409, over.text);
  assert.deepEqual(over.body, { error: "GROUP_FULL", limit: 32 });
  // The invitation already made still stands, and repeating it is not a 33rd.
  const again = await call("POST", "/groups/invite", { group: gid, to: b.id, version: 1 }, a.token);
  assert.equal(again.status, 200, again.text);
});

test("concurrent invitations cannot take a group past 32", async () => {
  const a = await account();
  const gid = await groupOf(a);
  await fakeMembers(gid, 26);
  const friends = await Promise.all(Array.from({ length: 10 }, () => account()));
  for (const f of friends) await DB.createFriendship(a.id, f.id);

  const replies = await Promise.all(
    friends.map((f) => call("POST", "/groups/invite", { group: gid, to: f.id, version: 1 }, a.token)),
  );
  assert.equal(replies.filter((r) => r.status === 200).length, 5, replies.map((r) => r.status).join(", "));
  assert.ok(replies.every((r) => r.status === 200 || (r.status === 409 && r.body.error === "GROUP_FULL")));
  const total = await q<{ n: number }>(
    `SELECT (SELECT count(*) FROM group_members WHERE group_id = $1)::int
          + (SELECT count(*) FROM group_invites WHERE group_id = $1)::int AS n`,
    [gid],
  );
  assert.equal(total.rows[0]!.n, 32);
});

// --- accepting, declining, cancelling ------------------------------------------------

test("accepting makes the invitee a member and raises the version by one", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  const before = (await view(a, gid))!;
  assert.equal(before.version, 2);
  await DB.createFriendship(a.id, c.id);
  await call("POST", "/groups/invite", { group: gid, to: c.id, version: 2 }, a.token);
  emqxCalls.length = 0;

  const res = await call("POST", "/groups/accept", { group: gid }, c.token);
  assert.equal(res.status, 200, res.text);
  const g: Group = res.body.group;
  assert.equal(g.version, 3);
  assert.equal(g.admin, a.id);
  assert.deepEqual(g.members.map((m) => m.id).sort(), ids(a, b, c));
  assert.equal(new Set(g.members.map((m) => m.mailbox_id)).size, 3, "one mailbox per member");
  assert.equal(g.invited, undefined, "the accepter is not the admin");

  // The accepter needs every mailbox in this answer; and nobody left, so the
  // members who were there keep theirs.
  for (const m of before.members) {
    assert.equal(g.members.find((x) => x.id === m.id)!.mailbox_id, m.mailbox_id);
  }
  assert.deepEqual(await view(b, gid), g, "every member is shown the same roster");
  assert.deepEqual((await listed(c)).invites, []);
  assert.deepEqual((await view(a, gid))!.invited, []);
  assert.deepEqual(nudged(), ids(a, b, c));
  assert.deepEqual(revoked(), [], "nobody left: no mailbox is retired");
});

test("an accept that lands while the admin's groups are read never shows the invitee as neither member nor invited", async () => {
  // The admin's app takes an invitee who is listed once and then no more as
  // someone who declined, and never puts them in the roster. So one answer
  // must hold one moment of the group: here the accept is committed after
  // the first statement of the read has run.
  const [a, c] = [await account(), await account()];
  const gid = await create(a);
  await DB.createFriendship(a.id, c.id);
  await call("POST", "/groups/invite", { group: gid, to: c.id, version: 1 }, a.token);

  const { rowsFor } = require("../../src/server/db/groups") as typeof import("../../src/server/db/groups");
  let statements = 0;
  const rows = await rowsFor(
    async (text, params) => {
      const res = await q(text, params);
      statements++;
      if (statements === 1) {
        const accepted = await call("POST", "/groups/accept", { group: gid }, c.token);
        assert.equal(accepted.status, 200, accepted.text);
      }
      return res as any;
    },
    a.id,
    gid,
  );
  const g = rows[0]!;
  const member = g.members.some((m) => m.id === c.id);
  const invited = (g.invited ?? []).some((i) => i.id === c.id);
  assert.equal(
    Number(member) + Number(invited),
    1,
    `the invitee is a member (${member}) or invited (${invited}), not neither and not both`,
  );
  assert.equal(member, g.version === 3, "and the version is the one of that moment");
});

test("an invitation whose inviter is blocked or unfriended since is neither shown nor accepted", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a);
  for (const who of [b, c]) {
    await DB.createFriendship(a.id, who.id);
    const sent = await call("POST", "/groups/invite", { group: gid, to: who.id, version: 1 }, a.token);
    assert.equal(sent.status, 200, sent.text);
  }
  assert.equal((await call("POST", "/friends/block", { peer: a.id }, b.token)).status, 200);
  assert.equal((await call("POST", "/friends/remove", { peer: a.id }, c.token)).status, 200);
  for (const who of [b, c]) {
    assert.deepEqual((await listed(who)).invites, []);
    const res = await call("POST", "/groups/accept", { group: gid }, who.token);
    assert.equal(res.status, 404, res.text);
    assert.deepEqual(res.body, { error: "NOT_FOUND" });
  }
  assert.equal(await version(gid), 1);
});

test("an accept that would be a 51st group is refused and keeps its invitation", async () => {
  const [a, b] = [await account(), await account()];
  await DB.createFriendship(a.id, b.id);
  await fakeGroupsFor(b, 48);
  const groups: string[] = [];
  for (let i = 0; i < 5; i++) {
    const gid = await create(a);
    groups.push(gid);
    assert.equal((await call("POST", "/groups/invite", { group: gid, to: b.id, version: 1 }, a.token)).status, 200);
  }
  // Concurrently: checked before the accept's transaction, all five saw room.
  const replies = await Promise.all(groups.map((gid) => call("POST", "/groups/accept", { group: gid }, b.token)));
  assert.equal(replies.filter((r) => r.status === 200).length, 2, replies.map((r) => r.status).join(", "));
  for (const r of replies.filter((x) => x.status !== 200)) {
    assert.equal(r.status, 409, r.text);
    assert.deepEqual(r.body, { error: "GROUP_LIMIT", limit: 50 });
  }
  const after = await listed(b);
  assert.equal(after.groups.length, 50);
  assert.equal(after.invites.length, 3, "a refused accept keeps its invitation");
});

test("declining removes the invitation and tells the admin", async () => {
  const [a, b] = [await account(), await account()];
  const gid = await groupOf(a);
  await DB.createFriendship(a.id, b.id);
  await call("POST", "/groups/invite", { group: gid, to: b.id, version: 1 }, a.token);
  emqxCalls.length = 0;

  const res = await call("POST", "/groups/decline", { group: gid }, b.token);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { ok: true });
  assert.deepEqual((await listed(b)).invites, []);
  const g = (await view(a, gid))!;
  assert.deepEqual(g.invited, []);
  assert.equal(g.version, 1);
  assert.deepEqual(nudged(), ids(a, b));

  const again = await call("POST", "/groups/decline", { group: gid }, b.token);
  assert.equal(again.status, 404, again.text);
  assert.deepEqual(again.body, { error: "NOT_FOUND" });
});

test("the admin cancels an invitation", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, c.id);
  await call("POST", "/groups/invite", { group: gid, to: c.id, version: 2 }, a.token);
  emqxCalls.length = 0;

  const notAdmin = await call("POST", "/groups/cancel", { group: gid, to: c.id, version: 2 }, b.token);
  assert.equal(notAdmin.status, 403, notAdmin.text);
  assert.deepEqual(notAdmin.body, { error: "NOT_ADMIN" });
  assert.equal((await listed(c)).invites.length, 1);

  const res = await call("POST", "/groups/cancel", { group: gid, to: c.username, version: 2 }, a.token);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { ok: true, version: 2 });
  assert.deepEqual((await listed(c)).invites, []);
  assert.deepEqual(nudged(), ids(a, c));

  const none = await call("POST", "/groups/cancel", { group: gid, to: c.id, version: 2 }, a.token);
  assert.equal(none.status, 404, none.text);
  assert.deepEqual(none.body, { error: "NO_INVITATION" });
});

// --- the version orders the admin's changes ---------------------------------------------

test("an admin request with a stale version is refused with the current one", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, c.id);
  await call("POST", "/groups/invite", { group: gid, to: c.id, version: 2 }, a.token);
  emqxCalls.length = 0;
  const before = await view(a, gid);

  for (const [path, body] of [
    ["/groups/invite", { to: c.id }],
    ["/groups/cancel", { to: c.id }],
    ["/groups/remove", { member: b.id }],
    ["/groups/handover", { to: b.id }],
  ] as const) {
    for (const stale of [1, 3]) {
      const res = await call("POST", path, { group: gid, ...body, version: stale }, a.token);
      assert.equal(res.status, 409, `${path} ${res.text}`);
      assert.deepEqual(res.body, { error: "STALE_VERSION", version: 2 }, path);
    }
  }
  assert.deepEqual(await view(a, gid), before, "nothing changed");
  assert.deepEqual(emqxCalls, [], "and the broker heard nothing");
});

test("an admin request without a version is malformed", async () => {
  const [a, b] = [await account(), await account()];
  const gid = await groupOf(a, b);
  for (const bad of [undefined, "2", 2.5, 0, -1, null]) {
    const res = await call("POST", "/groups/remove", { group: gid, member: b.id, version: bad }, a.token);
    assert.equal(res.status, 400, `${JSON.stringify(bad)} ${res.text}`);
    assert.equal(res.body.error, "INVALID_FIELD");
  }
  for (const bad of [undefined, "short", "Z".repeat(64), 7]) {
    const res = await call("POST", "/groups/leave", { group: bad }, a.token);
    assert.equal(res.status, 400, `${JSON.stringify(bad)} ${res.text}`);
    assert.equal(res.body.error, "INVALID_FIELD");
  }
});

// --- removing and leaving: the mailboxes of those who stay ---------------------------------

test("removing a member rotates every remaining mailbox and drops the old ones at the broker", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b, c);
  const before = (await view(a, gid))!;
  assert.equal(before.version, 3);

  const res = await call("POST", "/groups/remove", { group: gid, member: c.id, version: 3 }, a.token);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { ok: true, version: 4 });

  const after = (await view(a, gid))!;
  assert.equal(after.version, 4);
  assert.deepEqual(after.members.map((m) => m.id).sort(), ids(a, b));
  const { invited: _adminOnly, ...shared } = after;
  assert.deepEqual(await view(b, gid), shared);
  assert.equal(await view(c, gid), undefined, "the removed member is shown nothing");

  // The removed member knows every old mailbox id, and knowing the id is the
  // permission to publish there: none of them may stay in use.
  const old = new Set(before.members.map((m) => m.mailbox_id));
  for (const m of after.members) {
    assert.match(m.mailbox_id, HEX64);
    assert.ok(!old.has(m.mailbox_id), "a remaining member kept a mailbox the removed member knows");
  }
  assert.equal(new Set(after.members.map((m) => m.mailbox_id)).size, 2);

  // Every old subscription is dropped, the removed member's included.
  assert.deepEqual(revoked(), before.members.map((m) => `${m.id} ${m.mailbox_id}`).sort());
  assert.deepEqual(nudged(), ids(a, b, c));
});

test("only the admin removes, and only a member who is not the admin", async () => {
  const [a, b, c, outsider] = [await account(), await account(), await account(), await account()];
  const gid = await groupOf(a, b, c);

  const notAdmin = await call("POST", "/groups/remove", { group: gid, member: c.id, version: 3 }, b.token);
  assert.equal(notAdmin.status, 403, notAdmin.text);
  assert.deepEqual(notAdmin.body, { error: "NOT_ADMIN" });

  const noSuch = await call("POST", "/groups/remove", { group: gid, member: outsider.id, version: 3 }, a.token);
  assert.equal(noSuch.status, 404, noSuch.text);
  assert.deepEqual(noSuch.body, { error: "NO_SUCH_MEMBER" });

  const self = await call("POST", "/groups/remove", { group: gid, member: a.id, version: 3 }, a.token);
  assert.equal(self.status, 400, self.text);
  assert.equal(self.body.error, "SELF_REMOVE");

  assert.equal((await view(a, gid))!.version, 3);
  assert.deepEqual(emqxCalls, []);
});

test("a member who leaves is gone, and those who stay get new mailboxes", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b, c);
  const before = (await view(a, gid))!;

  const res = await call("POST", "/groups/leave", { group: gid }, b.token);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { ok: true });

  const after = (await view(a, gid))!;
  assert.equal(after.version, 4);
  assert.deepEqual(after.members.map((m) => m.id).sort(), ids(a, c));
  const old = new Set(before.members.map((m) => m.mailbox_id));
  assert.ok(after.members.every((m) => !old.has(m.mailbox_id)));
  assert.equal(await view(b, gid), undefined);
  assert.deepEqual(revoked(), before.members.map((m) => `${m.id} ${m.mailbox_id}`).sort());
  assert.deepEqual(nudged(), ids(a, b, c));
});

test("an admin who leaves while others remain leaves the group with no admin", async () => {
  const [a, b, c, d] = [await account(), await account(), await account(), await account()];
  const gid = await groupOf(a, b, c);
  await DB.createFriendship(a.id, d.id);
  const sent = await call("POST", "/groups/invite", { group: gid, to: d.id, version: 3 }, a.token);
  assert.equal(sent.status, 200, sent.text);
  const before = (await view(b, gid))!;
  emqxCalls.length = 0;

  const res = await call("POST", "/groups/leave", { group: gid }, a.token);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { ok: true });

  assert.equal(await view(a, gid), undefined);
  const after = (await view(b, gid))!;
  assert.deepEqual([after.admin, after.version], [null, 4]);
  assert.deepEqual(after.members.map((m) => m.id).sort(), ids(b, c));
  const old = new Set(before.members.map((m) => m.mailbox_id));
  assert.ok(
    after.members.every((m) => !old.has(m.mailbox_id)),
    "whoever left still knows the old ids",
  );
  assert.deepEqual(revoked(), before.members.map((m) => `${m.id} ${m.mailbox_id}`).sort());
  assert.deepEqual((await listed(d)).invites, [], "an invitation nobody can honour is withdrawn");
  assert.deepEqual(nudged(), ids(a, b, c, d));

  // Nobody is admin: the members stay, write and leave, and no one is added or removed.
  const invite = await call("POST", "/groups/invite", { group: gid, to: d.id, version: 4 }, b.token);
  assert.deepEqual([invite.status, invite.body], [409, { error: "GROUP_FROZEN" }]);
  assert.equal((await call("POST", "/groups/leave", { group: gid }, b.token)).status, 200);
});

test("someone made admin without asking can leave", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b, c);
  const handed = await call("POST", "/groups/handover", { group: gid, to: b.id, version: 3 }, a.token);
  assert.equal(handed.status, 200, handed.text);
  const res = await call("POST", "/groups/leave", { group: gid }, b.token);
  assert.equal(res.status, 200, res.text);
  assert.equal(await view(b, gid), undefined);
  assert.equal((await view(a, gid))!.admin, null);
});

test("an invitation waits for the invitee's account, and none is left for an account that went", async () => {
  const { tx } = require("../../src/server/db/pg") as typeof import("../../src/server/db/pg");
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, c.id);

  // An account on its way out holds its own row, as every path that removes one does.
  let held = () => {};
  let go = () => {};
  const holding = new Promise<void>((r) => {
    held = r;
  });
  const released = new Promise<void>((r) => {
    go = r;
  });
  const leaving = tx(async (t) => {
    await t.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [c.id]);
    held();
    await released;
    for (const sql of [
      `DELETE FROM group_invites WHERE to_id = $1`,
      `DELETE FROM sessions WHERE id = $1`,
      `DELETE FROM friendships WHERE id_lo = $1 OR id_hi = $1`,
      `DELETE FROM users WHERE id = $1`,
    ]) {
      await t.query(sql, [c.id]);
    }
  });
  await holding;

  const inviting = DB.inviteToGroup(a.id, gid, c.id, await version(gid), 32);
  const first = await Promise.race([
    inviting.then(() => "answered"),
    new Promise<string>((r) => setTimeout(() => r("waiting"), 300)),
  ]);
  // Whatever is found, the held row is let go: a failed check must not keep it.
  go();
  await leaving;
  assert.equal(first, "waiting", "the invitation must not be written behind the account's back");
  assert.equal((await inviting).outcome, "not-friends");
  assert.equal((await q(`SELECT 1 FROM group_invites WHERE to_id = $1`, [c.id])).rows.length, 0);
});

test("the last member leaving deletes the group and its invitations", async () => {
  const [a, b] = [await account(), await account()];
  const gid = await groupOf(a);
  await DB.createFriendship(a.id, b.id);
  await call("POST", "/groups/invite", { group: gid, to: b.id, version: 1 }, a.token);
  const mailbox = (await view(a, gid))!.members[0]!.mailbox_id;
  emqxCalls.length = 0;

  const res = await call("POST", "/groups/leave", { group: gid }, a.token);
  assert.equal(res.status, 200, res.text);
  for (const table of ["groups WHERE id", "group_members WHERE group_id", "group_invites WHERE group_id"]) {
    assert.equal((await q(`SELECT 1 FROM ${table} = $1`, [gid])).rows.length, 0, table);
  }
  assert.deepEqual((await listed(b)).invites, []);
  assert.deepEqual(revoked(), [`${a.id} ${mailbox}`]);
  assert.deepEqual(nudged(), ids(a, b), "the invitee is told the invitation is gone");
});

// --- a member's username changes ---------------------------------------------------------

test("a member's new username is told to the group, friends or not, and to nobody outside", async () => {
  const [ana, ben, cy, guest, outsider] = [
    await account(),
    await account(),
    await account(),
    await account(),
    await account(),
  ];
  const gid = await groupOf(ana, ben, cy);
  // A fourth is invited and has not answered: the members' list shows them.
  await DB.createFriendship(ana.id, guest.id);
  const sent = await call(
    "POST",
    "/groups/invite",
    { group: gid, to: guest.id, version: await version(gid) },
    ana.token,
  );
  assert.equal(sent.status, 200, sent.text);
  emqxCalls.length = 0;

  // Cy is a friend of Ana only: Ben shows Cy's name through the group alone.
  const renamed = await call("POST", "/username", { username: `n${crypto.randomBytes(6).toString("hex")}` }, cy.token);
  assert.equal(renamed.status, 200, renamed.text);
  assert.deepEqual(nudged(), ids(ana, ben), "the members who show Cy's name");

  // The invited one renames: every member shows them as invited.
  emqxCalls.length = 0;
  const again = await call("POST", "/username", { username: `n${crypto.randomBytes(6).toString("hex")}` }, guest.token);
  assert.equal(again.status, 200, again.text);
  assert.deepEqual(nudged(), ids(ana, ben, cy));
  assert.ok(!nudged().includes(outsider.id));
});

// --- handing the admin role over -----------------------------------------------------

test("the admin hands the role to a member, and the version goes up by one", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, c.id);
  await DB.createFriendship(b.id, c.id);
  const before = (await view(a, gid))!;

  const res = await call("POST", "/groups/handover", { group: gid, to: b.id, version: 2 }, a.token);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.body, { ok: true, version: 3 });

  const after = (await view(b, gid))!;
  assert.equal(after.admin, b.id);
  assert.equal(after.version, 3);
  assert.deepEqual(after.members, before.members, "nobody left: every mailbox stays");
  assert.deepEqual(revoked(), []);
  assert.deepEqual(nudged(), ids(a, b));

  const old = await call("POST", "/groups/invite", { group: gid, to: c.id, version: 3 }, a.token);
  assert.equal(old.status, 403, old.text);
  assert.deepEqual(old.body, { error: "NOT_ADMIN" });
  const now = await call("POST", "/groups/invite", { group: gid, to: c.id, version: 3 }, b.token);
  assert.equal(now.status, 200, now.text);

  // Having handed over, the former admin may leave.
  assert.equal((await call("POST", "/groups/leave", { group: gid }, a.token)).status, 200);
  assert.equal((await view(b, gid))!.version, 4);
});

test("a handover withdraws the invitations the former admin sent", async () => {
  // An invitee accepts a first roster only from the friend who invited them,
  // and after a handover that friend is not the one who sends it.
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, c.id);
  await call("POST", "/groups/invite", { group: gid, to: c.id, version: 2 }, a.token);
  emqxCalls.length = 0;

  assert.equal((await call("POST", "/groups/handover", { group: gid, to: b.id, version: 2 }, a.token)).status, 200);
  assert.deepEqual((await listed(c)).invites, []);
  assert.deepEqual((await view(b, gid))!.invited, []);
  assert.deepEqual(nudged(), ids(a, b, c));
});

test("only the admin hands over, and only to another member", async () => {
  const [a, b, outsider] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, outsider.id);

  const notAdmin = await call("POST", "/groups/handover", { group: gid, to: b.id, version: 2 }, b.token);
  assert.equal(notAdmin.status, 403, notAdmin.text);
  assert.deepEqual(notAdmin.body, { error: "NOT_ADMIN" });

  const noSuch = await call("POST", "/groups/handover", { group: gid, to: outsider.id, version: 2 }, a.token);
  assert.equal(noSuch.status, 404, noSuch.text);
  assert.deepEqual(noSuch.body, { error: "NO_SUCH_MEMBER" });

  const self = await call("POST", "/groups/handover", { group: gid, to: a.id, version: 2 }, a.token);
  assert.equal(self.status, 400, self.text);
  assert.equal(self.body.error, "SELF_HANDOVER");

  const g = (await view(a, gid))!;
  assert.deepEqual([g.admin, g.version], [a.id, 2]);
});

// --- a group whose admin is gone ---------------------------------------------------------

test("a group whose admin deleted their account stays, frozen", async () => {
  const [a, b, c, d] = [await account(), await account(), await account(), await account()];
  const gid = await groupOf(a, b, c);
  await DB.createFriendship(a.id, d.id);
  await DB.createFriendship(b.id, d.id);
  await call("POST", "/groups/invite", { group: gid, to: d.id, version: 3 }, a.token);
  const before = (await view(b, gid))!;
  emqxCalls.length = 0;

  assert.equal((await call("POST", "/account/delete", {}, a.token)).status, 200);

  const after = (await view(b, gid))!;
  assert.equal(after.admin, null);
  assert.equal(after.version, 4);
  assert.deepEqual(after.members.map((m) => m.id).sort(), ids(b, c));
  const old = new Set(before.members.map((m) => m.mailbox_id));
  assert.ok(
    after.members.every((m) => !old.has(m.mailbox_id)),
    "the deleted account's key still knows the old ids",
  );
  assert.deepEqual(revoked(), before.members.map((m) => `${m.id} ${m.mailbox_id}`).sort());
  assert.deepEqual((await listed(d)).invites, [], "an invitation nobody can honour is withdrawn");
  for (const who of [b, c, d]) assert.ok(nudged().includes(who.id), "everyone left is told");

  // Nobody can invite, remove, cancel or hand over.
  for (const [path, body] of [
    ["/groups/invite", { to: d.id }],
    ["/groups/cancel", { to: d.id }],
    ["/groups/remove", { member: c.id }],
    ["/groups/handover", { to: c.id }],
  ] as const) {
    const res = await call("POST", path, { group: gid, ...body, version: 4 }, b.token);
    assert.equal(res.status, 409, `${path} ${res.text}`);
    assert.deepEqual(res.body, { error: "GROUP_FROZEN" }, path);
  }

  // Members can still leave, and the last one out takes the group with them.
  assert.equal((await call("POST", "/groups/leave", { group: gid }, b.token)).status, 200);
  assert.equal((await view(c, gid))!.version, 5);
  assert.equal((await call("POST", "/groups/leave", { group: gid }, c.token)).status, 200);
  assert.equal((await q(`SELECT 1 FROM groups WHERE id = $1`, [gid])).rows.length, 0);
});

test("banning an admin freezes their groups and says what the broker must drop", async () => {
  const [a, b] = [await account(), await account()];
  const gid = await groupOf(a, b);
  const before = (await view(b, gid))!;

  const left = await DB.banUser(a.id);

  const after = (await view(b, gid))!;
  assert.deepEqual([after.admin, after.version], [null, 3]);
  assert.deepEqual(
    after.members.map((m) => m.id),
    [b.id],
  );
  assert.notEqual(after.members[0]!.mailbox_id, before.members.find((m) => m.id === b.id)!.mailbox_id);
  assert.deepEqual(
    left.retired.map((r) => `${r.userId} ${r.mailboxId}`).sort(),
    before.members.map((m) => `${m.id} ${m.mailbox_id}`).sort(),
  );
  assert.deepEqual([...left.notify].sort(), [b.id]);
});

test("deleting an account removes its memberships and invitations", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const shared = await groupOf(a, b);
  const alone = await groupOf(b);
  const invitedTo = await groupOf(c);
  await DB.createFriendship(c.id, b.id);
  await call("POST", "/groups/invite", { group: invitedTo, to: b.id, version: 1 }, c.token);
  const before = (await view(a, shared))!;
  emqxCalls.length = 0;

  assert.equal((await call("POST", "/account/delete", {}, b.token)).status, 200);

  for (const [table, col] of [
    ["group_members", "user_id"],
    ["group_invites", "to_id"],
    ["group_invites", "from_id"],
    ["groups", "admin_id"],
  ] as const) {
    const rows = await q(`SELECT 1 FROM ${table} WHERE ${col} = $1`, [b.id]);
    assert.equal(rows.rows.length, 0, `${table}.${col} still holds a row for the deleted account`);
  }
  assert.equal((await q(`SELECT 1 FROM groups WHERE id = $1`, [alone])).rows.length, 0, "a group of one goes with it");

  const after = (await view(a, shared))!;
  assert.deepEqual([after.admin, after.version], [a.id, 3], "the admin is still there: not frozen");
  assert.deepEqual(
    after.members.map((m) => m.id),
    [a.id],
  );
  assert.notEqual(after.members[0]!.mailbox_id, before.members.find((m) => m.id === a.id)!.mailbox_id);
  assert.ok(revoked().includes(`${a.id} ${before.members.find((m) => m.id === a.id)!.mailbox_id}`));
  assert.deepEqual((await view(c, invitedTo))!.invited, []);
  for (const who of [a, c]) assert.ok(nudged().includes(who.id));
});

// --- a non-member learns nothing -------------------------------------------------------------

test("an unknown group and a group one is not in are the same answer", async () => {
  const [a, b, outsider, invitee] = [await account(), await account(), await account(), await account()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, invitee.id);
  await DB.createFriendship(outsider.id, b.id);
  await call("POST", "/groups/invite", { group: gid, to: invitee.id, version: 2 }, a.token);
  emqxCalls.length = 0;
  const unknown = hex64();

  const requests: Array<[string, (group: string) => object]> = [
    ["/groups/invite", (group) => ({ group, to: b.id, version: 2 })],
    ["/groups/cancel", (group) => ({ group, to: invitee.id, version: 2 })],
    ["/groups/remove", (group) => ({ group, member: b.id, version: 2 })],
    ["/groups/handover", (group) => ({ group, to: b.id, version: 2 })],
    ["/groups/leave", (group) => ({ group })],
    ["/groups/accept", (group) => ({ group })],
    ["/groups/decline", (group) => ({ group })],
  ];
  for (const [path, body] of requests) {
    const real = await call("POST", path, body(gid), outsider.token);
    const none = await call("POST", path, body(unknown), outsider.token);
    assert.equal(real.status, 404, `${path} ${real.text}`);
    assert.deepEqual(real.body, { error: "NOT_FOUND" }, path);
    assert.deepEqual([none.status, none.text], [real.status, real.text], `${path} tells a real group from none`);
  }
  // A wrong version must not be how a stranger learns the group exists.
  const stale = await call("POST", "/groups/remove", { group: gid, member: b.id, version: 1 }, outsider.token);
  assert.deepEqual([stale.status, stale.body], [404, { error: "NOT_FOUND" }]);

  // An invitee knows the group's id and size, and no more: they are not a member.
  for (const [path, body] of requests.slice(0, 5)) {
    const res = await call("POST", path, body(gid), invitee.token);
    assert.deepEqual([res.status, res.body], [404, { error: "NOT_FOUND" }], path);
  }
  assert.deepEqual((await listed(outsider)).groups, []);
  assert.equal((await view(a, gid))!.version, 2);
  assert.deepEqual(emqxCalls, []);
});

test("the group routes need a session", async () => {
  for (const path of ["create", "invite", "accept", "decline", "cancel", "remove", "leave", "handover"]) {
    const res = await call("POST", `/groups/${path}`, { group: hex64() });
    assert.equal(res.status, 401, `${path} ${res.text}`);
  }
  assert.equal((await call("GET", "/groups")).status, 401);
});

// --- reach: members of one group open sessions with each other ------------------------

test("a member claims a co-member's prekeys without being their friend, and a stranger does not", async () => {
  // A group message is sealed once per member on a pairwise session, and a
  // session starts from the other side's prekeys. Friendship was the only
  // permission to claim them; sharing a group is the second.
  const [a, b, c, stranger] = [await account(), await keyed(), await keyed(), await account()];
  await groupOf(a, b, c);
  assert.equal(await DB.areFriends(b.id, c.id), false, "the two are friends of the admin only");

  const res = await call("POST", "/prekeys/claim", { peer: b.id }, c.token);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.medium.index, currentPeriod());
  assert.deepEqual(res.body.oneTime, { id: 1, prekey: "b1".repeat(7237) });
  assert.deepEqual(await claim(b, c), [200, undefined], "and the other way");

  assert.deepEqual(await claim(stranger, b), [403, "NOT_FRIENDS"]);
  assert.deepEqual(await claim(b, b), [403, "NOT_FRIENDS"], "being in a group is no reason to claim one's own");
});

test("someone invited who has not accepted reaches no member, and no member reaches them", async () => {
  // An invitation is not membership: until it is accepted the invitee is
  // nobody's co-member, whatever the admin's friendship lets the admin do.
  const [a, b, invitee] = [await account(), await keyed(), await keyed()];
  const gid = await groupOf(a, b);
  await DB.createFriendship(a.id, invitee.id);
  const sent = await call("POST", "/groups/invite", { group: gid, to: invitee.id, version: 2 }, a.token);
  assert.equal(sent.status, 200, sent.text);

  assert.deepEqual(await claim(invitee, b), [403, "NOT_FRIENDS"]);
  assert.deepEqual(await claim(b, invitee), [403, "NOT_FRIENDS"]);

  assert.equal((await call("POST", "/groups/accept", { group: gid }, invitee.token)).status, 200);
  assert.deepEqual(await claim(invitee, b), [200, undefined]);
});

test("a member who was removed, or who left, no longer reaches the others", async () => {
  const [a, b, c, d] = [await account(), await keyed(), await keyed(), await keyed()];
  const gid = await groupOf(a, b, c, d);
  assert.deepEqual(await claim(c, b), [200, undefined]);

  const removed = await call("POST", "/groups/remove", { group: gid, member: c.id, version: 4 }, a.token);
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual(await claim(c, b), [403, "NOT_FRIENDS"]);
  assert.deepEqual(await claim(b, c), [403, "NOT_FRIENDS"]);

  assert.equal((await call("POST", "/groups/leave", { group: gid }, d.token)).status, 200);
  assert.deepEqual(await claim(d, b), [403, "NOT_FRIENDS"]);
  assert.deepEqual(await claim(b, d), [403, "NOT_FRIENDS"]);
});

test("a block either way stops co-members reaching each other, and lifting it restores them", async () => {
  // Blocking a friend ends the friendship, which ends the reach. A co-member
  // stays in the group, so the block itself must be what stops them.
  const [a, b, c] = [await account(), await keyed(), await keyed()];
  await groupOf(a, b, c);
  assert.equal((await call("POST", "/friends/block", { peer: c.id }, b.token)).status, 200);

  assert.deepEqual(await claim(c, b), [403, "NOT_FRIENDS"]);
  assert.deepEqual(await claim(b, c), [403, "NOT_FRIENDS"], "the blocker does not open a session either");
  assert.equal(
    (await call("GET", "/prekeys/count", undefined, b.token)).body.remaining,
    1,
    "the refused claim consumed a key anyway",
  );

  assert.equal((await call("POST", "/friends/unblock", { peer: c.id }, b.token)).status, 200);
  assert.deepEqual(await claim(c, b), [200, undefined]);
});

test("a co-member's claims are held to the same per-pair allowance as a friend's", async () => {
  // Sharing a group must not be a cheaper way to drain a pool than friendship is.
  const [a, b, c] = [await account(), await keyed(), await keyed()];
  await groupOf(a, b, c);
  await q(
    `INSERT INTO prekeys_onetime (id, key_id, prekey)
     SELECT $1, i, repeat('c2', 7237) FROM generate_series(2, 12) i`,
    [b.id],
  );
  let withOneTime = 0;
  for (let i = 0; i < 8; i++) {
    const res = await call("POST", "/prekeys/claim", { peer: b.id }, c.token);
    assert.equal(res.status, 200, res.text);
    if (res.body.oneTime) withOneTime++;
  }
  const left = (await call("GET", "/prekeys/count", undefined, b.token)).body.remaining;
  assert.equal(left, 12 - withOneTime);
  assert.ok(withOneTime < 8 && left > 0, `${withOneTime} of 8 claims took a one-time key`);
});

test("a mailbox names its owner for the push bridge, until it is retired", async () => {
  const [a, b, c] = [await account(), await account(), await account()];
  const gid = await groupOf(a, b, c);
  const before = (await view(a, gid))!.members;
  for (const m of before) assert.equal(await DB.getMailboxOwner(m.mailbox_id), m.id);
  assert.equal(await DB.getMailboxOwner(hex64()), null, "an id nobody holds");

  assert.equal((await call("POST", "/groups/leave", { group: gid }, c.token)).status, 200);
  for (const m of before) {
    assert.equal(await DB.getMailboxOwner(m.mailbox_id), null, "a retired mailbox wakes nobody");
  }
  for (const m of (await view(a, gid))!.members) assert.equal(await DB.getMailboxOwner(m.mailbox_id), m.id);
});

// ── Reports from a group ──

interface Filed {
  reporter_id: string;
  conversation_id: string | null;
  group_id: string | null;
  category: string;
  message_excerpt: string | null;
}

const reportsAbout = async (who: Account): Promise<Filed[]> =>
  (
    await q<Filed>(
      `SELECT reporter_id, conversation_id, group_id, category, message_excerpt FROM reports WHERE reported_id = $1`,
      [who.id],
    )
  ).rows;

/** `from` reports `about` for what happened in group `gid`: the status and the error, if any. */
async function report(
  from: Account,
  gid: string,
  about: Account,
  more: Record<string, unknown> = {},
): Promise<[number, string | undefined]> {
  const res = await call(
    "POST",
    "/report",
    { group: gid, peer: about.id, category: "harassment", ...more },
    from.token,
  );
  return [res.status, res.body?.error];
}

test("a member reports another member of the group who is no friend of theirs", async () => {
  const [ana, ben, cy] = [await account(), await account(), await account()];
  const gid = await groupOf(ana, ben, cy);
  assert.equal(await DB.areFriends(ben.id, cy.id), false);
  assert.deepEqual(await report(ben, gid, cy, { excerpt: "something vile", messageId: "m1" }), [200, undefined]);
  assert.deepEqual(await reportsAbout(cy), [
    {
      reporter_id: ben.id,
      conversation_id: null,
      group_id: gid,
      category: "harassment",
      message_excerpt: "something vile",
    },
  ]);
  // The admin is reported like anyone, and reports like anyone.
  assert.deepEqual(await report(cy, gid, ana), [200, undefined]);
  assert.deepEqual(await report(ana, gid, ben), [200, undefined]);
});

test("a report from a group is refused from outside it, and about anyone who is not in it", async () => {
  const [ana, ben, guest, outsider] = [await account(), await account(), await account(), await account()];
  const gid = await groupOf(ana, ben);
  await DB.createFriendship(ana.id, guest.id);
  const invited = await call(
    "POST",
    "/groups/invite",
    { group: gid, to: guest.id, version: await version(gid) },
    ana.token,
  );
  assert.equal(invited.status, 200, invited.text);

  // From outside, a group that exists and one that does not are the same answer.
  assert.deepEqual(await report(outsider, gid, ben), [404, "NO_GROUP"]);
  assert.deepEqual(await report(outsider, hex64(), ben), [404, "NO_GROUP"]);
  assert.deepEqual(await report(guest, gid, ben), [404, "NO_GROUP"], "an invitation is not a membership");
  assert.deepEqual(await report(ben, gid, outsider), [400, "PEER_MISMATCH"]);
  assert.deepEqual(await report(ben, gid, guest), [400, "PEER_MISMATCH"]);
  assert.deepEqual(await report(ben, gid, ben), [400, "PEER_MISMATCH"]);
  for (const who of [ana, ben, guest, outsider]) assert.deepEqual(await reportsAbout(who), []);
});

test("a report names a conversation or a group, never both", async () => {
  const [ana, ben] = [await account(), await account()];
  const gid = await groupOf(ana, ben);
  const friendship = await q<{ convo_id: string }>(
    `SELECT convo_id FROM friendships WHERE id_lo = LEAST($1, $2) AND id_hi = GREATEST($1, $2)`,
    [ana.id, ben.id],
  );
  const both = await call(
    "POST",
    "/report",
    { group: gid, conversation: friendship.rows[0]!.convo_id, peer: ana.id, category: "spam" },
    ben.token,
  );
  assert.equal(both.status, 400, both.text);
  assert.equal(both.body.error, "INVALID_FIELD");
  const neither = await call("POST", "/report", { peer: ana.id, category: "spam" }, ben.token);
  assert.equal(neither.status, 400, neither.text);
  assert.deepEqual(await reportsAbout(ana), []);
});

test("someone removed, or who left, is reportable and can report until the window closes", async () => {
  const [ana, ben, cy] = [await account(), await account(), await account()];
  const gid = await groupOf(ana, ben, cy);
  const removed = await call(
    "POST",
    "/groups/remove",
    { group: gid, member: cy.id, version: await version(gid) },
    ana.token,
  );
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual(await report(ben, gid, cy), [200, undefined], "removing them does not make it unreportable");
  assert.deepEqual(await report(cy, gid, ben), [200, undefined], "and they may still report what they saw");

  const left = await call("POST", "/groups/leave", { group: gid }, ben.token);
  assert.equal(left.status, 200, left.text);
  assert.deepEqual(await report(ben, gid, ana), [200, undefined], "leaving first does not either");

  await q(`UPDATE ended_group_members SET expires_at = now() - interval '1 second' WHERE group_id = $1`, [gid]);
  assert.deepEqual(await report(ben, gid, ana), [404, "NO_GROUP"]);
  assert.deepEqual(await report(ana, gid, cy), [400, "PEER_MISMATCH"]);
});

test("someone who left reports only who was in the group while they were", async () => {
  const [ana, ben, cy, dee] = [await account(), await account(), await account(), await account()];
  const gid = await groupOf(ana, ben, cy);
  const left = await call("POST", "/groups/leave", { group: gid }, ben.token);
  assert.equal(left.status, 200, left.text);
  await join(ana, gid, dee);

  assert.deepEqual(await report(ben, gid, cy), [200, undefined], "cy was there with ben");
  // To ben, dee is the same answer as someone who was never in the group.
  assert.deepEqual(await report(ben, gid, dee), [400, "PEER_MISMATCH"]);
  assert.deepEqual(await reportsAbout(dee), []);
  assert.deepEqual(await report(dee, gid, ben), [400, "PEER_MISMATCH"], "nor did dee ever see ben there");
  assert.deepEqual(await report(dee, gid, cy), [200, undefined]);
});

test("two who left are reportable to each other when their times in the group met", async () => {
  const [ana, ben, cy, dee] = [await account(), await account(), await account(), await account()];
  const gid = await groupOf(ana, ben, cy);
  for (const who of [ben, cy]) {
    const left = await call("POST", "/groups/leave", { group: gid }, who.token);
    assert.equal(left.status, 200, left.text);
  }
  assert.deepEqual(await report(ben, gid, cy), [200, undefined]);
  assert.deepEqual(await report(cy, gid, ben), [200, undefined]);

  // dee joins and leaves after both were gone: their times never met.
  await join(ana, gid, dee);
  const left = await call("POST", "/groups/leave", { group: gid }, dee.token);
  assert.equal(left.status, 200, left.text);
  assert.deepEqual(await report(dee, gid, ben), [400, "PEER_MISMATCH"]);
  assert.deepEqual(await report(ben, gid, dee), [400, "PEER_MISMATCH"]);
  assert.deepEqual(await report(dee, gid, ana), [200, undefined]);
});

test("someone who came back is judged on both of their times in the group", async () => {
  const [ana, ben, cy] = [await account(), await account(), await account()];
  const gid = await groupOf(ana, ben, cy);
  let left = await call("POST", "/groups/leave", { group: gid }, cy.token);
  assert.equal(left.status, 200, left.text);
  left = await call("POST", "/groups/leave", { group: gid }, ben.token);
  assert.equal(left.status, 200, left.text);
  await join(ana, gid, ben);
  // ben is a member again, and cy left before that: what they shared was ben's first time.
  assert.deepEqual(await report(ben, gid, cy), [200, undefined]);
  assert.deepEqual(await report(cy, gid, ben), [200, undefined]);
});

test("a row from before a departure kept its times counts as having always been there", async () => {
  const [ana, ben, cy] = [await account(), await account(), await account()];
  const gid = await groupOf(ana, ben);
  const left = await call("POST", "/groups/leave", { group: gid }, ben.token);
  assert.equal(left.status, 200, left.text);
  await q(`UPDATE ended_group_members SET joined_at = NULL WHERE group_id = $1`, [gid]);
  await join(ana, gid, cy);
  assert.deepEqual(await report(ben, gid, ana), [200, undefined]);
  assert.deepEqual(await report(ben, gid, cy), [400, "PEER_MISMATCH"], "cy joined after ben left");
});

test("a report's category is checked before the group is looked at", async () => {
  const [ana, ben, outsider] = [await account(), await account(), await account()];
  const gid = await groupOf(ana, ben);
  // With a category the server has no procedure for, a member and a stranger
  // get one answer, whoever they name.
  for (const [from, about] of [
    [ben, ana],
    [ben, outsider],
    [outsider, ana],
  ] as const) {
    assert.deepEqual(await report(from, gid, about, { category: "nonsense" }), [400, "INVALID_FIELD"]);
  }
  const friendship = await q<{ convo_id: string }>(
    `SELECT convo_id FROM friendships WHERE id_lo = LEAST($1, $2) AND id_hi = GREATEST($1, $2)`,
    [ana.id, ben.id],
  );
  const res = await call(
    "POST",
    "/report",
    { conversation: friendship.rows[0]!.convo_id, peer: ana.id, category: "nonsense" },
    outsider.token,
  );
  assert.deepEqual([res.status, res.body?.error], [400, "INVALID_FIELD"]);
});

test("a group its last member left is reportable until the window closes, and then leaves nothing", async () => {
  const [ana, ben] = [await account(), await account()];
  const gid = await groupOf(ana, ben);
  assert.equal((await call("POST", "/groups/leave", { group: gid }, ben.token)).status, 200);
  assert.equal((await call("POST", "/groups/leave", { group: gid }, ana.token)).status, 200);
  assert.equal((await q(`SELECT 1 FROM groups WHERE id = $1`, [gid])).rowCount, 0);
  assert.deepEqual(await report(ben, gid, ana), [200, undefined]);

  await q(`UPDATE ended_group_members SET expires_at = now() - interval '1 second' WHERE group_id = $1`, [gid]);
  const purged = await sweepExpired();
  assert.ok((purged.ended_group_members ?? 0) >= 2, JSON.stringify(purged));
  assert.equal((await q(`SELECT 1 FROM ended_group_members WHERE group_id = $1`, [gid])).rowCount, 0);
});

test("leaving the same group again keeps one record, whose window starts again", async () => {
  const [ana, ben] = [await account(), await account()];
  const gid = await groupOf(ana, ben);
  assert.equal((await call("POST", "/groups/leave", { group: gid }, ben.token)).status, 200);
  const invited = await call(
    "POST",
    "/groups/invite",
    { group: gid, to: ben.id, version: await version(gid) },
    ana.token,
  );
  assert.equal(invited.status, 200, invited.text);
  assert.equal((await call("POST", "/groups/accept", { group: gid }, ben.token)).status, 200);
  assert.equal((await call("POST", "/groups/leave", { group: gid }, ben.token)).status, 200);
  const rows = await q(`SELECT 1 FROM ended_group_members WHERE group_id = $1 AND user_id = $2`, [gid, ben.id]);
  assert.equal(rows.rowCount, 1);
});

test("a deleted account leaves no record of the groups it was in", async () => {
  const [ana, ben] = [await account(), await account()];
  const gid = await groupOf(ana, ben);
  await DB.deleteUser(ben.id);
  assert.equal((await q(`SELECT 1 FROM ended_group_members WHERE user_id = $1`, [ben.id])).rowCount, 0);
  assert.equal(
    (await q(`SELECT 1 FROM group_members WHERE group_id = $1 AND user_id = $2`, [gid, ben.id])).rowCount,
    0,
  );
});
