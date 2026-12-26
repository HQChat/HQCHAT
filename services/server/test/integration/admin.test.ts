// The admin dashboard against a real database: what an operator sees (names,
// not ids) and what each button does to the rows and to the broker.
//
// The broker is a recorder. The guards are exercised over real HTTP, since
// what they check is headers a browser sends.

import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, test } from "node:test";
import { setLogLevel } from "@hqchat/common/logger";
import type { Enforcement } from "../../src/admin/actions";
import { createAdminHandler } from "../../src/admin/app";
import { DB } from "../../src/server/db/api";
import { q } from "../../src/server/db/pg";
import { createUser, topicId } from "../helpers/fixtures";
import { closePg, requirePg } from "../pg-helper";

setLogLevel("silent");

const CSRF = "test-token";
const calls: string[] = [];
let kickWorks = true;
const enforce: Enforcement = {
  kick: async (id) => {
    calls.push(`kick ${id}`);
    return kickWorks;
  },
  revokeFriendshipTopics: async (id, friendId) => {
    calls.push(`revoke ${id} ${friendId}`);
  },
  revokeMailboxes: async (retired) => {
    for (const r of retired) calls.push(`mailbox ${r.userId} ${r.mailboxId}`);
  },
  notifyGraphChanged: async (ids) => {
    calls.push(`nudge ${ids.join(",")}`);
  },
};

let server: http.Server;
let port = 0;

before(async () => {
  await requirePg();
  server = http.createServer(createAdminHandler({ enforce, csrf: CSRF }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await closePg();
});

const created: string[] = [];

/** An account with a random key and, when given, a username unique to this run. */
async function account(name?: string): Promise<{ id: string; username: string | null }> {
  const pk = crypto.randomBytes(64).toString("hex");
  const username = name ? `${name}_${crypto.randomBytes(3).toString("hex")}` : null;
  const id = await createUser(pk, username ?? undefined);
  created.push(id);
  return { id, username };
}

async function report(
  reporterId: string,
  reportedId: string,
  extra: { note?: string; excerpt?: string; evidence?: Buffer } = {},
) {
  return DB.createReport({
    reporterId,
    reportedId,
    conversationId: topicId(reporterId, reportedId),
    category: "harassment",
    note: extra.note ?? null,
    excerpt: extra.excerpt ?? null,
    evidence: extra.evidence ?? null,
  });
}

afterEach(async () => {
  calls.length = 0;
  kickWorks = true;
  const ids = [...new Set(created)];
  created.length = 0;
  if (!ids.length) return;
  await q(`DELETE FROM reports WHERE reporter_id = ANY($1::text[]) OR reported_id = ANY($1::text[])`, [ids]);
  await q(`DELETE FROM friendships WHERE id_lo = ANY($1::text[]) OR id_hi = ANY($1::text[])`, [ids]);
  await q(`DELETE FROM users WHERE id = ANY($1::text[])`, [ids]);
  await q(`DELETE FROM banned_ids WHERE id = ANY($1::text[])`, [ids]);
});

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; form?: Record<string, string> } = {},
): Promise<Reply> {
  const body = opts.form ? new URLSearchParams(opts.form).toString() : undefined;
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}

const get = (path: string) => request("GET", path);

/**
 * Whether `s` appears in the text a person sees, i.e. inside a text node, not
 * in a tag's attributes (links and forms carry ids in their URLs). `s` is hex.
 */
const shown = (body: string, s: string) => new RegExp(`>[^<]*${s}`).test(body);

/** A form post as the dashboard's own page sends it. */
function post(path: string, form: Record<string, string> = {}): Promise<Reply> {
  return request("POST", path, {
    headers: { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" },
    form: { csrf: CSRF, ...form },
  });
}

// ── guards ─────────────────────────────────────────────────────────────────

test("a request for another host name is refused, so a rebinding page cannot read the dashboard", async () => {
  const r = await request("GET", "/users", { headers: { host: `evil.example:${port}` } });
  assert.equal(r.status, 421);
  assert.doesNotMatch(r.body, /hqchat admin/);
});

test("a post without this origin, or without the token, changes nothing", async () => {
  const a = await account("victim");
  const path = `/users/${a.id}/delete`;
  const tries: Array<Record<string, string>> = [
    {},
    { origin: "https://evil.example" },
    { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "cross-site" },
  ];
  for (const headers of tries) {
    const r = await request("POST", path, { headers, form: { csrf: CSRF, confirm: "yes" } });
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  const stale = await request("POST", path, {
    headers: { origin: `http://127.0.0.1:${port}` },
    form: { csrf: "guessed", confirm: "yes" },
  });
  assert.equal(stale.status, 403);
  assert.ok(await DB.adminUser(a.id), "the account is still there");
  assert.deepEqual(calls, []);
});

test("every page forbids script and framing", async () => {
  const r = await get("/reports");
  assert.equal(r.status, 200);
  const csp = String(r.headers["content-security-policy"] ?? "");
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /script-src/);
  assert.equal(r.headers["x-frame-options"], "DENY");
  assert.equal(r.headers["cache-control"], "no-store");
  // Under no-referrer a browser sends `Origin: null` with every form post, and
  // the origin check refuses them all (found in a real browser, not here).
  assert.equal(r.headers["referrer-policy"], "same-origin");
  assert.doesNotMatch(r.body, /no-referrer/);
  assert.doesNotMatch(r.body, /<script/i);
});

// ── users ──────────────────────────────────────────────────────────────────

test("the users page lists usernames and finds one by the start of its name, case ignored", async () => {
  const a = await account("Zelda");
  const b = await account("other");
  const all = await get("/users");
  assert.match(all.body, new RegExp(`@${a.username}`));
  assert.equal(shown(all.body, a.id), false, "the full id is not shown in the list");

  const found = await get(`/users?q=${encodeURIComponent(`@${a.username?.slice(0, 7).toLowerCase()}`)}`);
  assert.match(found.body, new RegExp(`@${a.username}`));
  assert.doesNotMatch(found.body, new RegExp(`@${b.username}`));
});

test("a search for % or _ matches those characters only, not every account", async () => {
  await account("someone");
  for (const s of ["%", "_", "\\"]) {
    const r = await get(`/users?q=${encodeURIComponent(s)}`);
    assert.match(r.body, /No account matches/, s);
  }
});

test("delete asks first, then removes the account and tells the broker", async () => {
  const a = await account("leaving");
  const friend = await account("friend");
  await DB.createFriendship(a.id, friend.id);

  const ask = await post(`/users/${a.id}/delete`);
  assert.equal(ask.status, 200);
  assert.match(ask.body, new RegExp(`Delete @${a.username}\\?`));
  assert.match(ask.body, /1 friendship/);
  assert.ok(await DB.adminUser(a.id), "nothing happens before the second click");

  const r = await post(`/users/${a.id}/delete`, { confirm: "yes" });
  assert.equal(r.status, 303);
  assert.match(r.headers.location ?? "", /^\/users\?ok=deleted/);
  assert.equal(await DB.adminUser(a.id), null);
  assert.equal(await DB.isBanned(a.id), false, "a delete is not a ban");
  assert.deepEqual(calls, [`kick ${a.id}`, `revoke ${a.id} ${friend.id}`, `nudge ${friend.id}`]);

  const after = await get(r.headers.location ?? "");
  assert.match(after.body, new RegExp(`Deleted @${a.username}`));
});

test("removing a group member here retires the mailboxes they knew and tells the group", async () => {
  const a = await account("member");
  const admin = await account("groupadmin");
  const made = await DB.createGroup(admin.id, 50);
  assert.ok(made !== "limit");
  const gid = made.id;
  await DB.createFriendship(admin.id, a.id);
  assert.equal((await DB.inviteToGroup(admin.id, gid, a.id, 1, 32)).outcome, "invited");
  assert.equal((await DB.acceptGroupInvite(a.id, gid, 50)).outcome, "accepted");
  const before = (await DB.listGroups(admin.id)).groups[0]!;
  try {
    await post(`/users/${a.id}/ban`, { confirm: "yes" });
    const after = (await DB.listGroups(admin.id)).groups[0]!;
    assert.deepEqual([after.version, after.members.map((m) => m.id)], [3, [admin.id]]);
    for (const m of before.members)
      assert.ok(calls.includes(`mailbox ${m.id} ${m.mailbox_id}`), "an old mailbox stays");
    assert.ok(calls.some((c) => c.startsWith("nudge ") && c.includes(admin.id)));
  } finally {
    await q(`DELETE FROM groups WHERE id = $1`, [gid]);
  }
});

test("when the broker cannot disconnect them, the page says so", async () => {
  const a = await account("offline");
  kickWorks = false;
  const r = await post(`/users/${a.id}/ban`, { confirm: "yes" });
  assert.match(r.headers.location ?? "", /ok=offline/);
});

// ── bans ───────────────────────────────────────────────────────────────────

test("a ban keeps the username, shows it on the bans page, and can be lifted", async () => {
  const a = await account("spammer");
  const r = await post(`/users/${a.id}/ban`, { confirm: "yes" });
  assert.equal(r.status, 303);
  assert.equal(await DB.isBanned(a.id), true);
  assert.equal(await DB.adminUser(a.id), null);

  const bans = await get("/bans");
  assert.match(bans.body, new RegExp(`@${a.username}`));

  const lift = await post(`/bans/${a.id}/unban`);
  assert.equal(lift.status, 303);
  assert.equal(await DB.isBanned(a.id), false);
  assert.match((await get(lift.headers.location ?? "")).body, new RegExp(`Lifted the ban on @${a.username}`));
});

test("ban by username from the bans page goes through the same confirmation", async () => {
  const a = await account("byname");
  const r = await post("/bans", { who: `@${a.username}` });
  assert.equal(r.status, 200);
  assert.match(r.body, new RegExp(`Ban @${a.username}\\?`));
  assert.match(r.body, new RegExp(`action="/users/${a.id}/ban"`));
  assert.equal(await DB.isBanned(a.id), false);

  const unknown = await post("/bans", { who: "nobody_by_that_name" });
  assert.equal(unknown.status, 404);
});

// ── reports ────────────────────────────────────────────────────────────────

test("an open report names both sides and marks the excerpt unverified, escaped", async () => {
  const reporter = await account("reporter");
  const reported = await account("reported");
  await report(reporter.id, reported.id, { note: "<b>rude</b>", excerpt: "hi \u202eevil" });

  const r = await get("/reports");
  assert.match(r.body, new RegExp(`@${reported.username}`));
  assert.match(r.body, new RegExp(`@${reporter.username}`));
  assert.match(r.body, /UNVERIFIED/);
  assert.match(r.body, /&lt;b&gt;rude&lt;\/b&gt;/);
  assert.match(r.body, /hi \\u202eevil/);
});

test("a report from a group is marked as one, and one from a conversation is not", async () => {
  const [a, b] = [await account("grp_reporter"), await account("grp_reported")];
  await report(a.id, b.id);
  assert.doesNotMatch((await get("/reports")).body, /in a group/);
  await DB.createReport({ reporterId: a.id, reportedId: b.id, groupId: "ab".repeat(32), category: "harassment" });
  assert.match((await get("/reports")).body, /<span class="tag">in a group<\/span>/);
});

test("a reported file is only ever a download of its sealed bytes", async () => {
  const reporter = await account("filer");
  const reported = await account("sender");
  const sealed = Buffer.from("HQCR\x01 sealed bytes", "latin1");
  const id = await report(reporter.id, reported.id, { evidence: sealed });

  const r = await get("/reports");
  assert.match(r.body, /sealed to the moderation key/);
  assert.match(r.body, new RegExp(`href="/reports/${id}/evidence"`));
  assert.doesNotMatch(r.body, /<img|data:/, "never rendered");

  const file = await get(`/reports/${id}/evidence`);
  assert.equal(file.status, 200);
  assert.equal(file.headers["content-type"], "application/octet-stream");
  assert.match(String(file.headers["content-disposition"]), /^attachment;/);
  assert.equal(file.body, sealed.toString("latin1"));

  const none = await get(`/reports/${await report(reporter.id, reported.id)}/evidence`);
  assert.equal(none.status, 404);
});

test("the upload log shows who uploaded a blob and the hash the review tool checks", async () => {
  const uploader = await account("uploader");
  const blobId = crypto.randomBytes(32).toString("hex");
  const sha256 = crypto.randomBytes(32).toString("hex");
  await DB.recordMediaUpload({
    blobId,
    uploaderId: uploader.id,
    sha256,
    size: 1234,
    deleteHash: crypto.randomBytes(32),
  });
  try {
    const r = await get(`/uploads?blob=${blobId}`);
    assert.equal(r.status, 200);
    assert.match(r.body, new RegExp(`@${uploader.username}`));
    assert.match(r.body, new RegExp(`<code>${sha256}</code>`));

    const unknown = await get(`/uploads?blob=${"ab".repeat(32)}`);
    assert.match(unknown.body, /No upload logged/);
    const junk = await get(`/uploads?blob=${encodeURIComponent("<script>")}`);
    assert.equal(junk.status, 200);
    // Anything but a blob id is dropped, never echoed back into the page.
    assert.ok(!junk.body.toLowerCase().includes("script"), "the query is not echoed");
  } finally {
    await q(`DELETE FROM media_uploads WHERE blob_id = $1`, [blobId]);
  }
});

test("a decision closes the report once; a second decision is refused", async () => {
  const reporter = await account("r1");
  const reported = await account("r2");
  const id = await report(reporter.id, reported.id);

  const r = await post(`/reports/${id}/resolve`, { disposition: "warned" });
  assert.equal(r.status, 303);
  assert.deepEqual(calls, [], "warned touches nothing");
  const again = await post(`/reports/${id}/resolve`, { disposition: "no-action" });
  assert.equal(again.status, 409);

  const handled = await get("/reports?show=handled");
  assert.match(handled.body, new RegExp(`@${reported.username}`));
  assert.match(handled.body, /<b>warned<\/b>/);
});

test("eject disconnects without deleting", async () => {
  const reporter = await account("r3");
  const reported = await account("r4");
  const id = await report(reporter.id, reported.id);
  await post(`/reports/${id}/resolve`, { disposition: "ejected" });
  assert.deepEqual(calls, [`kick ${reported.id}`]);
  assert.ok(await DB.adminUser(reported.id));
});

test("ban from a report asks first, then bans with the username and closes the report", async () => {
  const reporter = await account("r5");
  const reported = await account("r6");
  const id = await report(reporter.id, reported.id);

  const ask = await post(`/reports/${id}/resolve`, { disposition: "banned" });
  assert.equal(ask.status, 200);
  assert.match(ask.body, new RegExp(`Ban @${reported.username}\\?`));
  assert.equal(await DB.isBanned(reported.id), false);

  const r = await post(`/reports/${id}/resolve`, { disposition: "banned", confirm: "yes" });
  assert.equal(r.status, 303);
  assert.equal(await DB.isBanned(reported.id), true);
  assert.deepEqual((await DB.adminBans()).find((b) => b.id === reported.id)?.username, reported.username);
  // The report outlives the account, and still names it.
  const handled = await get("/reports?show=handled");
  assert.match(handled.body, new RegExp(`@${reported.username}`));
  assert.match(handled.body, /banned/);
});

test("a user's page lists the reports against them", async () => {
  const reporter = await account("r7");
  const reported = await account("r8");
  await report(reporter.id, reported.id, { note: "first" });
  const r = await get(`/users/${reported.id}`);
  assert.equal(r.status, 200);
  assert.equal(shown(r.body, reported.id), true, "the full id is on the account's own page");
  assert.match(r.body, /first/);
  assert.equal((await get(`/users/${"0".repeat(64)}`)).status, 404);
});

// ── sims ───────────────────────────────────────────────────────────────────

/** The dashboard as it reads at `now`, on a server of its own; far from today, so only this test's rows are in range. */
async function simsAt(now: string): Promise<string> {
  const at = new Date(now);
  const s = http.createServer(createAdminHandler({ enforce, csrf: CSRF, now: () => at }));
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/sim`);
    assert.equal(res.status, 200);
    return await res.text();
  } finally {
    await new Promise((r) => s.close(r));
  }
}

test("the sims page reads the sim node's reports: the latest hour, each sim, and a missed objective", async () => {
  const metrics = (counts: Record<string, number>) => ({
    windowMs: 3_600_000,
    counts: { pingsSent: 300, echoesBack: 300, "invitesSent.sims": 4, "dials.wss": 2, ...counts },
    ms: { "rtt.wss.online": { n: 150, p50: 200, p95: 640, p99: 900, max: 1200 } },
    uptimePct: 100,
  });
  const add = (hour: string, sim: string, m: unknown) =>
    q("INSERT INTO sim_reports (hour, sim, metrics) VALUES ($1, $2, $3)", [hour, sim, JSON.stringify(m)]);
  try {
    await add("2031-03-04T14:00:00Z", "all", metrics({}));
    await add("2031-03-04T14:00:00Z", "echo_02", metrics({ pingsSent: 28 }));
    await add("2031-03-04T13:00:00Z", "all", metrics({ lost: 30 }));
    // Older than the page looks back.
    await add("2031-03-03T10:00:00Z", "all", metrics({ pingsSent: 77777 }));

    const body = await simsAt("2031-03-04T15:20:00Z");
    assert.match(body, /Every objective met in the hour from 2031-03-04 14:00 UTC/);
    assert.match(body, /<th>Pings sent<\/th><td class="num">300<\/td>/);
    assert.match(body, /<td class="num">640 ms<\/td>/);
    assert.match(body, /Invites sent to sims/);
    assert.match(body, /<td>echo_02<\/td>\s*<td>WebSocket<\/td>\s*<td class="num">28<\/td>/);
    assert.match(body, /<td class="nowrap">03-04 13:00<\/td>[\s\S]*?<span class="tag bad">loss<\/span>/);
    assert.match(body, /<td class="nowrap">03-04 12:00<\/td><td colspan="7" class="bad">no report<\/td>/);
    assert.doesNotMatch(body, /77777/);

    // Two hours on with nothing new, the node has gone silent.
    assert.match(await simsAt("2031-03-04T17:20:00Z"), /The sim node has stopped reporting: 2 hour\(s\) missing/);
    assert.match(await simsAt("2031-06-01T00:00:00Z"), /No report in the last 24 hours/);
  } finally {
    await q("DELETE FROM sim_reports WHERE hour >= '2031-01-01'");
  }
});

test("malformed ids and unknown decisions are refused without touching the database", async () => {
  assert.equal((await post("/reports/not-a-uuid/resolve", { disposition: "warned" })).status, 404);
  const reporter = await account("r9");
  const reported = await account("r10");
  const id = await report(reporter.id, reported.id);
  assert.equal((await post(`/reports/${id}/resolve`, { disposition: "obliterate" })).status, 400);
  assert.equal((await post("/users/XYZ/delete", { confirm: "yes" })).status, 404);
});
