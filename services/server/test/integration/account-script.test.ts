// The export an operator sends in answer to a lawful request, or to an account
// holder who asks for a copy of their data.
//
// Two ways it can be wrong, and both are worse than no tool:
//
//   * IT LEAVES SOMETHING OUT. The answer to an authority says "there is nothing
//     else for this account". A table the export forgot makes that sentence false.
//   * IT PUTS TOO MUCH IN. A request about one account is not a request about its
//     contacts' other contacts, and a reported excerpt is somebody else's words.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { after, test } from "node:test";
import { setLogLevel } from "@hqchat/common/logger";
import { collect, NOT_HELD, render, report, TABLES_READ, TABLES_WITHOUT_ACCOUNT_ROWS } from "../../scripts/account";
import { q } from "../../src/server/db/pg";
import { createUser } from "../helpers/fixtures";
import { closePg, requirePg } from "../pg-helper";

test.before(requirePg);

setLogLevel("silent");

const hex = (bytes: number) => crypto.randomBytes(bytes).toString("hex");
const name = (prefix: string) => `${prefix}${hex(5)}`;

const created: string[] = [];
const groups: string[] = [];

async function account(prefix: string): Promise<{ id: string; username: string }> {
  const username = name(prefix);
  const id = await createUser(hex(64), username);
  created.push(id);
  return { id, username };
}

async function befriend(a: string, b: string): Promise<void> {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  await q(`INSERT INTO friendships (id_lo, id_hi) VALUES ($1, $2)`, [lo, hi]);
}

async function group(admin: string, members: string[]): Promise<string> {
  const id = hex(32);
  groups.push(id);
  await q(`INSERT INTO groups (id, admin_id) VALUES ($1, $2)`, [id, admin]);
  for (const m of [admin, ...members]) {
    await q(`INSERT INTO group_members (group_id, user_id, mailbox_id) VALUES ($1, $2, $3)`, [id, m, hex(32)]);
  }
  return id;
}

after(async () => {
  const ids = [...new Set(created)];
  await q(`DELETE FROM groups WHERE id = ANY($1::text[])`, [groups]);
  for (const sql of [
    `DELETE FROM group_invites WHERE to_id = ANY($1::text[]) OR from_id = ANY($1::text[])`,
    `DELETE FROM ended_group_members WHERE user_id = ANY($1::text[])`,
    `DELETE FROM reports WHERE reported_id = ANY($1::text[]) OR reporter_id = ANY($1::text[])`,
    `DELETE FROM media_uploads WHERE uploader_id = ANY($1::text[])`,
    `DELETE FROM blocks WHERE blocker_id = ANY($1::text[]) OR blocked_id = ANY($1::text[])`,
    `DELETE FROM invites WHERE to_id = ANY($1::text[]) OR from_id = ANY($1::text[])`,
    `DELETE FROM ended_friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`,
    `DELETE FROM friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`,
    `DELETE FROM push_tokens WHERE id = ANY($1::text[])`,
    `DELETE FROM sessions WHERE id = ANY($1::text[])`,
    `DELETE FROM mqtt_session_keys WHERE id = ANY($1::text[])`,
    `DELETE FROM active_today WHERE id = ANY($1::text[])`,
    `DELETE FROM auth_challenges WHERE id = ANY($1::text[])`,
    `DELETE FROM rate_counters WHERE split_part(key, ':', 3) = ANY($1::text[])`,
    `DELETE FROM banned_ids WHERE id = ANY($1::text[])`,
    `DELETE FROM users WHERE id = ANY($1::text[])`,
  ]) {
    await q(sql, [ids]);
  }
  await closePg();
});

test("every table in the schema is either read or stated to hold no account's rows", async () => {
  const found = await q<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
  );
  const accountedFor = [...TABLES_READ, ...Object.keys(TABLES_WITHOUT_ACCOUNT_ROWS)].sort();
  assert.deepEqual(
    found.rows.map((r) => r.table_name),
    accountedFor,
    "a new table belongs in collect() or in TABLES_WITHOUT_ACCOUNT_ROWS with its reason",
  );
});

test("a name nobody holds finds nothing", async () => {
  assert.equal(await collect(name("nobody")), null);
  assert.equal(await collect(hex(32)), null);
});

test("every table that names the account is in its export", async () => {
  const subject = await account("subj");
  const friend = await account("frnd");
  const former = await account("frmr");
  const asker = await account("askr");
  const asked = await account("askd");
  const blocked = await account("blkd");
  const blocker = await account("blkr");

  await befriend(subject.id, friend.id);
  const [lo, hi] = subject.id < former.id ? [subject.id, former.id] : [former.id, subject.id];
  await q(
    `INSERT INTO ended_friendships (convo_id, id_lo, id_hi, expires_at) VALUES ($1, $2, $3, now() + interval '30 days')`,
    [hex(32), lo, hi],
  );
  await q(`INSERT INTO invites (to_id, from_id) VALUES ($1, $2)`, [subject.id, asker.id]);
  await q(`INSERT INTO invites (to_id, from_id) VALUES ($1, $2)`, [asked.id, subject.id]);
  await q(`INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)`, [subject.id, blocked.id]);
  await q(`INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)`, [blocker.id, subject.id]);
  await q(`INSERT INTO push_tokens (id, platform, environment, token) VALUES ($1, 'android', 'production', $2)`, [
    subject.id,
    "token-for-the-subject",
  ]);
  await q(`INSERT INTO sessions (token_hash, id, expires_at) VALUES ($1, $2, now() + interval '1 hour')`, [
    hex(32),
    subject.id,
  ]);
  await q(
    `INSERT INTO mqtt_session_keys (id, key_id, pubkey, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')`,
    [subject.id, hex(16), crypto.randomBytes(32)],
  );
  await q(`INSERT INTO active_today (id) VALUES ($1)`, [subject.id]);
  await q(
    `INSERT INTO auth_challenges (id, challenge_id, source, proof, expires_at)
     VALUES ($1, $2, 'digest-of-an-address', 'proof', now() + interval '1 minute')`,
    [subject.id, hex(16)],
  );
  const counter = `init:pk:${subject.id}:digest-of-an-address`;
  await q(`INSERT INTO rate_counters (key, n, window_ends_at) VALUES ($1, 3, now() + interval '1 minute')`, [counter]);
  const own = await group(subject.id, [friend.id]);
  const joined = await group(friend.id, [subject.id]);
  const left = hex(32);
  await q(
    `INSERT INTO ended_group_members (group_id, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days')`,
    [left, subject.id],
  );
  await q(`INSERT INTO group_invites (group_id, to_id, from_id) VALUES ($1, $2, $3)`, [own, asked.id, subject.id]);
  const blob = hex(32);
  await q(`INSERT INTO media_uploads (blob_id, uploader_id, sha256, size, delete_hash) VALUES ($1, $2, $3, 4096, $4)`, [
    blob,
    subject.id,
    hex(32),
    crypto.randomBytes(32),
  ]);
  await q(`INSERT INTO reports (reporter_id, reported_id, conversation_id, category) VALUES ($1, $2, $3, 'spam')`, [
    friend.id,
    subject.id,
    hex(32),
  ]);
  await q(`INSERT INTO reports (reporter_id, reported_id, group_id, category) VALUES ($1, $2, $3, 'other')`, [
    subject.id,
    friend.id,
    joined,
  ]);

  const e = await collect(subject.username);
  assert.ok(e, "the account is found by its username");
  assert.equal(e.account?.id, subject.id);
  assert.equal(e.account?.username, subject.username);
  assert.equal(e.ban, null);
  assert.deepEqual(
    e.devices.map((d) => [d.platform, d.environment, d.token]),
    [["android", "production", "token-for-the-subject"]],
  );
  assert.equal(e.sessions.length, 1);
  assert.equal(e.brokerKeys.length, 1);
  assert.deepEqual(
    e.signInChallenges.map((c) => c.source),
    ["digest-of-an-address"],
  );
  assert.deepEqual(
    e.rateCounters.map((c) => [c.key, c.count]),
    [[counter, 3]],
  );
  assert.equal(e.activeToday, true);
  assert.deepEqual(
    e.contacts.map((c) => [c.id, c.username]),
    [[friend.id, friend.username]],
  );
  assert.deepEqual(
    e.endedContacts.map((c) => c.id),
    [former.id],
  );
  assert.deepEqual(
    e.invitations.received.map((i) => i.id),
    [asker.id],
  );
  assert.deepEqual(
    e.invitations.sent.map((i) => i.id),
    [asked.id],
  );
  assert.deepEqual(
    e.blocks.made.map((b) => b.id),
    [blocked.id],
  );
  assert.deepEqual(
    e.blocks.received.map((b) => b.id),
    [blocker.id],
  );
  assert.deepEqual(
    e.groups.map((g) => [g.groupId, g.admin]).sort(),
    [
      [own, true],
      [joined, false],
    ].sort(),
  );
  assert.deepEqual(
    e.formerGroups.map((g) => g.groupId),
    [left],
  );
  assert.deepEqual(
    e.groupInvitations.sent.map((i) => [i.groupId, i.id]),
    [[own, asked.id]],
  );
  assert.deepEqual(
    e.uploads.map((u) => [u.blobId, u.size]),
    [[blob, 4096]],
  );
  assert.deepEqual(
    e.reports.about.map((r) => r.category),
    ["spam"],
  );
  assert.deepEqual(
    e.reports.filed.map((r) => r.category),
    ["other"],
  );

  const byId = await collect(subject.id);
  assert.equal(byId?.account?.username, subject.username, "and by its id");
});

test("rows between other accounts stay out", async () => {
  const subject = await account("subj");
  const a = await account("othr");
  const b = await account("othr");
  await befriend(a.id, b.id);
  await q(`INSERT INTO blocks (blocker_id, blocked_id) VALUES ($1, $2)`, [a.id, b.id]);
  await q(`INSERT INTO push_tokens (id, platform, environment, token) VALUES ($1, 'ios', 'production', $2)`, [
    a.id,
    "token-of-somebody-else",
  ]);
  await group(a.id, [b.id]);

  const e = await collect(subject.id);
  assert.ok(e);
  assert.deepEqual(e.contacts, []);
  assert.deepEqual(e.blocks, { made: [], received: [] });
  assert.deepEqual(e.devices, []);
  assert.deepEqual(e.groups, []);
  assert.ok(!render(e).includes("token-of-somebody-else"));
});

test("a report is listed without what the reporter wrote", async () => {
  const subject = await account("subj");
  const reporter = await account("rptr");
  await q(
    `INSERT INTO reports (reporter_id, reported_id, conversation_id, category, reporter_note, message_excerpt)
     VALUES ($1, $2, $3, 'harassment', 'the-note-typed-by-the-reporter', 'the-excerpt-handed-in')`,
    [reporter.id, subject.id, hex(32)],
  );

  const e = await collect(subject.id);
  assert.ok(e);
  assert.equal(e.reports.about.length, 1);
  const text = `${render(e)}\n${JSON.stringify(e)}`;
  assert.ok(!text.includes("the-note-typed-by-the-reporter"));
  assert.ok(!text.includes("the-excerpt-handed-in"));
});

test("a banned account is still found, by its id and by the name it had", async () => {
  const id = hex(32);
  const username = name("gone");
  created.push(id);
  await q(`INSERT INTO banned_ids (id, username) VALUES ($1, $2)`, [id, username]);

  for (const who of [id, username]) {
    const e = await collect(who);
    assert.ok(e, `found by ${who === id ? "id" : "name"}`);
    assert.equal(e.account, null, "its account row is gone");
    assert.equal(e.ban?.username, username);
  }
});

test("a name that a banned account held before says so", async () => {
  const holder = await account("held");
  const before = hex(32);
  created.push(before);
  await q(`INSERT INTO banned_ids (id, username) VALUES ($1, $2)`, [before, holder.username]);

  const e = await collect(holder.username);
  assert.equal(e?.account?.id, holder.id, "the account that holds the name now");
  assert.deepEqual(
    e?.formerHolders.map((f) => f.id),
    [before],
  );
  assert.match(render(e), /held this name before/);
});

test("the text names the account and what the server does not hold", async () => {
  const subject = await account("subj");
  const friend = await account("frnd");
  await befriend(subject.id, friend.id);
  await q(`INSERT INTO push_tokens (id, platform, environment, token) VALUES ($1, 'ios', 'production', $2)`, [
    subject.id,
    "token-in-the-text",
  ]);

  const e = await collect(subject.id);
  assert.ok(e);
  const text = render(e);
  for (const part of [subject.id, subject.username, friend.username, "token-in-the-text", "ios", ...NOT_HELD]) {
    assert.ok(text.includes(part), `the text has ${part}`);
  }
});

/** Everything `report` printed, and its exit code. */
async function printed(who: string | undefined, json: boolean): Promise<{ out: string; code: number }> {
  const real = { log: console.log, error: console.error };
  const lines: string[] = [];
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  try {
    const code = await report(who, json);
    return { out: lines.join("\n"), code };
  } finally {
    Object.assign(console, real);
  }
}

test("the json form parses to the same export", async () => {
  const subject = await account("subj");
  const { out, code } = await printed(subject.username, true);
  assert.equal(code, 0);
  const parsed = JSON.parse(out) as { account: { id: string }; notHeld: string[] };
  assert.equal(parsed.account.id, subject.id);
  assert.deepEqual(parsed.notHeld, [...NOT_HELD]);
});

test("no argument and an unknown account both fail, and say why", async () => {
  const missing = await printed(undefined, false);
  assert.equal(missing.code, 2);
  assert.match(missing.out, /usage: hqcat-ops account/);

  const unknown = await printed(name("nobody"), false);
  assert.equal(unknown.code, 1);
  assert.match(unknown.out, /no account/);
});
